import "server-only";

import { createHash } from "crypto";
import pdfParse from "pdf-parse";
import { NextRequest, NextResponse } from "next/server";

import { supabaseAdmin } from "@/lib/supabase-admin";
import { requireApiRole } from "@/lib/require-api-role";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_PDF_SIZE = 15 * 1024 * 1024;
const MAX_TEXT_SIZE = 2_000_000;
const BATCH_SIZE = 5;

const FIRST_PAGE_MAX_TEXT = 8000;
const TITLE_TEXT_SIZE = 2500;
const FIRST_PAGE_PREVIEW_SIZE = 1200;

const SEBI_HOSTS = new Set([
  "www.sebi.gov.in",
  "sebi.gov.in",
]);

type EvidenceRecord = {
  id: string;
  issuer_name: string | null;
  source_url: string | null;
  evidence_type: string;
  validation_status: string;
  metadata: Record<string, unknown> | null;
};

type DocumentType =
  | "drhp"
  | "udrhp_i"
  | "draft_abridged_prospectus"
  | "rhp"
  | "prospectus"
  | "addendum"
  | "other"
  | null;

type UnderlyingDocumentType =
  | "drhp"
  | "udrhp_i"
  | "rhp"
  | "prospectus"
  | "other"
  | null;

type AuditResult = {
  evidence_id: string;
  issuer_name: string | null;
  source_url: string | null;
  previous_validation_status: string;
  previous_document_status: unknown;

  audit_status: string;
  issuer_text_match: boolean;
  issuer_identity_status: "unverified";

  document_classification_status:
    | "ambiguous"
    | "unverified";

  document_type: DocumentType;
  underlying_document_type: UnderlyingDocumentType;

  classification_note?: string;
  classification_signals?: string[];

  first_page_extraction?: "available" | "unavailable";
  first_page_text_preview?: string | null;

  detected_ipo_type: null;
  ipo_type_candidate?: "Mainboard" | "SME" | null;
  ipo_type_status?: "candidate_only" | "conflict" | "not_explicit";
  ipo_type_signals?: string[];

  classification_source_url?: string | null;
  pdf_sha256?: string;
  matching_method?: string;

  manual_review_required: boolean;
};

function jsonResponse(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
    },
  });
}

function sha256(buffer: Buffer): string {
  return createHash("sha256")
    .update(buffer)
    .digest("hex");
}

function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeIssuerTokens(value: string): string[] {
  const ignored = new Set([
    "limited",
    "ltd",
    "private",
    "pvt",
    "company",
    "co",
    "incorporated",
    "inc",
    "corporation",
    "corp",
  ]);

  return [
    ...new Set(
      normalizeText(value)
        .split(" ")
        .filter(
          (token) =>
            token.length > 1 &&
            !ignored.has(token)
        )
    ),
  ];
}

function checkIssuerTextMatch(
  issuerName: string,
  pdfText: string
): boolean {
  const tokens = normalizeIssuerTokens(issuerName);

  if (tokens.length < 2) {
    return false;
  }

  const phrase = tokens.join(" ");

  const openingText = normalizeText(
    pdfText.slice(0, 30_000)
  );

  return ` ${openingText} `.includes(
    ` ${phrase} `
  );
}

function isValidPdfUrl(value: string): boolean {
  try {
    const url = new URL(value);
    const pathname = url.pathname.toLowerCase();

    return (
      url.protocol === "https:" &&
      SEBI_HOSTS.has(url.hostname) &&
      !url.username &&
      !url.password &&
      !url.port &&
      pathname.endsWith(".pdf") &&
      (
        pathname.startsWith("/sebi_data/attachdocs/") ||
        pathname.startsWith("/sebi_data/commondocs/") ||
        pathname.startsWith("/filings/public-issues/")
      )
    );
  } catch {
    return false;
  }
}

async function downloadPdf(url: string): Promise<Buffer> {
  const response = await fetch(url, {
    method: "GET",
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    headers: {
      "User-Agent":
        "Mozilla/5.0 (compatible; Capital360IPO/1.0)",
      Accept: "application/pdf,application/octet-stream",
      Referer: "https://www.sebi.gov.in/",
    },
  });

  if (!response.ok) {
    throw new Error(`PDF_HTTP_${response.status}`);
  }

  const contentLength = Number(
    response.headers.get("content-length") || 0
  );

  if (contentLength > MAX_PDF_SIZE) {
    throw new Error("PDF_TOO_LARGE");
  }

  if (!response.body) {
    throw new Error("PDF_BODY_MISSING");
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let totalSize = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();

      if (done) {
        break;
      }

      totalSize += value.length;

      if (totalSize > MAX_PDF_SIZE) {
        await reader.cancel();
        throw new Error("PDF_TOO_LARGE");
      }

      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }

  const buffer = Buffer.concat(chunks);

  if (
    buffer.length < 8 ||
    buffer.subarray(0, 5).toString("ascii") !== "%PDF-"
  ) {
    throw new Error("INVALID_PDF");
  }

  return buffer;
}

/**
 * Phrase detection only.
 * It never establishes official verification.
 */
function detectUnderlyingDocument(
  text: string
): {
  candidate: UnderlyingDocumentType;
  signals: string[];
  ambiguous: boolean;
} {
  const signals: string[] = [];
  const candidates = new Set<UnderlyingDocumentType>();

  const patterns: Array<{
    type: UnderlyingDocumentType;
    pattern: RegExp;
    signal: string;
  }> = [
    {
      type: "udrhp_i",
      pattern:
        /\bupdated\s+draft\s+red\s+herring\s+prospectus\s*[-–]?\s*i\b|\budrhp\s*[-–]?\s*i\b/i,
      signal: "underlying_udrhp_i_phrase",
    },
    {
      type: "drhp",
      pattern:
        /\bdraft\s+red\s+herring\s+prospectus\b|\bdrhp\b/i,
      signal: "underlying_drhp_phrase",
    },
    {
      type: "rhp",
      pattern:
        /\bred\s+herring\s+prospectus\b|\brhp\b/i,
      signal: "underlying_rhp_phrase",
    },
  ];

  for (const item of patterns) {
    if (item.pattern.test(text)) {
      candidates.add(item.type);
      signals.push(item.signal);
    }
  }

  if (candidates.size > 1) {
    return {
      candidate: null,
      signals,
      ambiguous: true,
    };
  }

  return {
    candidate:
      candidates.size === 1
        ? [...candidates][0]
        : null,
    signals,
    ambiguous: false,
  };
}

/**
 * V3:
 * Classification is based only on the first-page
 * title area, not the complete PDF.
 *
 * Phrase detection is not official verification.
 */
function classifyDocument(titleText: string): {
  document_type: DocumentType;
  underlying_document_type: UnderlyingDocumentType;
  classification_status: "ambiguous" | "unverified";
  classification_signals: string[];
  classification_note: string;
} {
  const normalized = normalizeText(titleText);
  const signals: string[] = [];

  const candidates = new Set<DocumentType>();

  const titlePatterns: Array<{
    type: DocumentType;
    pattern: RegExp;
    signal: string;
  }> = [
    {
      type: "draft_abridged_prospectus",
      pattern:
        /\bdraft\s+abridged\s+prospectus\b/i,
      signal: "draft_abridged_prospectus_phrase",
    },
    {
      type: "udrhp_i",
      pattern:
        /\bupdated\s+draft\s+red\s+herring\s+prospectus\s*[-–]?\s*i\b|\budrhp\s*[-–]?\s*i\b/i,
      signal: "udrhp_i_phrase",
    },
    {
      type: "drhp",
      pattern:
        /\bdraft\s+red\s+herring\s+prospectus\b|\bdrhp\b/i,
      signal: "drhp_phrase",
    },
    {
      type: "rhp",
      pattern:
        /\bred\s+herring\s+prospectus\b|\brhp\b/i,
      signal: "rhp_phrase",
    },
  ];

  for (const item of titlePatterns) {
    if (item.pattern.test(normalized)) {
      candidates.add(item.type);
      signals.push(item.signal);
    }
  }

  const hasAddendum =
    /\baddendum\b/i.test(normalized);

  if (hasAddendum) {
    signals.push("addendum_phrase");
  }

  const underlying = detectUnderlyingDocument(
    normalized
  );

  signals.push(...underlying.signals);

  if (candidates.size > 1) {
    return {
      document_type: null,
      underlying_document_type: null,
      classification_status: "ambiguous",
      classification_signals: signals,
      classification_note:
        "Multiple document-type phrases detected in first-page title area. Manual review required.",
    };
  }

  if (hasAddendum) {
    return {
      document_type: "addendum",
      underlying_document_type: underlying.candidate,
      classification_status: "ambiguous",
      classification_signals: signals,
      classification_note:
        "Addendum phrase detected. Related filing and title require manual review.",
    };
  }

  if (candidates.size === 0) {
    return {
      document_type: null,
      underlying_document_type: underlying.candidate,
      classification_status: "unverified",
      classification_signals: signals,
      classification_note:
        "No sufficiently specific document title detected in first-page title area.",
    };
  }

  const candidate = [...candidates][0];

  return {
    document_type: candidate,
    underlying_document_type: underlying.candidate,
    classification_status: "ambiguous",
    classification_signals: signals,
    classification_note:
      "A document-type phrase was detected in the first-page title area. This is only a candidate, not official verification.",
  };
}

function detectIpoType(firstPageText: string): {
  candidate: "Mainboard" | "SME" | null;
  status: "candidate_only" | "conflict" | "not_explicit";
  signals: string[];
} {
  const text = firstPageText.slice(
    0,
    FIRST_PAGE_MAX_TEXT
  );

  const signals: string[] = [];

  const smePatterns = [
    /\bBSE\s+SME\b/i,
    /\bNSE\s+EMERGE\b/i,
    /\bSME\s+platform\b/i,
    /\bsmall\s+and\s+medium\s+enterprises?\s+platform\b/i,
  ];

  const mainboardPatterns = [
    /\bmain\s*board\b/i,
    /\bmainboard\b/i,
  ];

  const hasSme = smePatterns.some((pattern) => {
    const match = text.match(pattern);

    if (match) {
      signals.push(`SME:${match[0]}`);
    }

    return Boolean(match);
  });

  const hasMainboard = mainboardPatterns.some((pattern) => {
    const match = text.match(pattern);

    if (match) {
      signals.push(`Mainboard:${match[0]}`);
    }

    return Boolean(match);
  });

  if (hasSme && hasMainboard) {
    return {
      candidate: null,
      status: "conflict",
      signals,
    };
  }

  if (hasSme) {
    return {
      candidate: "SME",
      status: "candidate_only",
      signals,
    };
  }

  if (hasMainboard) {
    return {
      candidate: "Mainboard",
      status: "candidate_only",
      signals,
    };
  }

  return {
    candidate: null,
    status: "not_explicit",
    signals: [],
  };
}

async function auditEvidence(
  record: EvidenceRecord
): Promise<AuditResult> {
  const base = {
    evidence_id: record.id,
    issuer_name: record.issuer_name,
    source_url: record.source_url,
    previous_validation_status: record.validation_status,
    previous_document_status:
      record.metadata?.document_status ?? null,
  };

  if (
    !record.source_url ||
    !isValidPdfUrl(record.source_url)
  ) {
    return {
      ...base,
      audit_status: "rejected_pdf_url",
      issuer_text_match: false,
      issuer_identity_status: "unverified",
      document_classification_status: "unverified",
      document_type: null,
      underlying_document_type: null,
      detected_ipo_type: null,
      manual_review_required: true,
    };
  }

  if (!record.issuer_name) {
    return {
      ...base,
      audit_status: "issuer_name_missing",
      issuer_text_match: false,
      issuer_identity_status: "unverified",
      document_classification_status: "unverified",
      document_type: null,
      underlying_document_type: null,
      detected_ipo_type: null,
      manual_review_required: true,
    };
  }

  try {
    const buffer = await downloadPdf(record.source_url);

    // Parse complete PDF for issuer text matching.
    let fullParsed;

    try {
      fullParsed = await pdfParse(buffer);
    } catch {
      return {
        ...base,
        audit_status: "pdf_parse_failed",
        issuer_text_match: false,
        issuer_identity_status: "unverified",
        document_classification_status: "unverified",
        document_type: null,
        underlying_document_type: null,
        detected_ipo_type: null,
        pdf_sha256: sha256(buffer),
        manual_review_required: true,
      };
    }

    const pdfText = String(
      fullParsed.text || ""
    ).slice(0, MAX_TEXT_SIZE);

    if (!pdfText.trim()) {
      return {
        ...base,
        audit_status: "empty_pdf_text",
        issuer_text_match: false,
        issuer_identity_status: "unverified",
        document_classification_status: "unverified",
        document_type: null,
        underlying_document_type: null,
        detected_ipo_type: null,
        pdf_sha256: sha256(buffer),
        manual_review_required: true,
      };
    }

    // Parse only page 1 separately.
    let firstPageText = "";

    try {
      const firstPageParsed = await pdfParse(
        buffer,
        { max: 1 }
      );

      firstPageText = String(
        firstPageParsed.text || ""
      ).slice(0, FIRST_PAGE_MAX_TEXT);
    } catch {
      firstPageText = "";
    }

    const issuerTextMatch = checkIssuerTextMatch(
      record.issuer_name,
      pdfText
    );

    // Only the first-page title area is used
    // for document-type classification.
    const titleText = firstPageText.slice(
      0,
      TITLE_TEXT_SIZE
    );

    const classification = classifyDocument(
      titleText
    );

    // IPO type signals are also taken from page 1.
    const ipoType = detectIpoType(firstPageText);

    return {
      ...base,

      audit_status: issuerTextMatch
        ? "issuer_name_text_match_manual_review_required"
        : "issuer_name_not_found_manual_review",

      issuer_text_match: issuerTextMatch,
      issuer_identity_status: "unverified",

      document_classification_status:
        classification.classification_status,

      document_type: issuerTextMatch
        ? classification.document_type
        : null,

      underlying_document_type: issuerTextMatch
        ? classification.underlying_document_type
        : null,

      classification_note:
        classification.classification_note,

      classification_signals:
        classification.classification_signals,

      first_page_extraction: firstPageText.trim()
        ? "available"
        : "unavailable",

      first_page_text_preview: firstPageText
        ? firstPageText.slice(
            0,
            FIRST_PAGE_PREVIEW_SIZE
          )
        : null,

      detected_ipo_type: null,

      ipo_type_candidate: issuerTextMatch
        ? ipoType.candidate
        : null,

      ipo_type_status: issuerTextMatch
        ? ipoType.status
        : "not_explicit",

      ipo_type_signals: ipoType.signals,

      classification_source_url:
        issuerTextMatch &&
        classification.document_type
          ? record.source_url
          : null,

      pdf_sha256: sha256(buffer),

      matching_method:
        "normalized_issuer_phrase_in_full_pdf_opening_text",

      manual_review_required: true,
    };
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "UNKNOWN_ERROR";

    const allowedErrors = new Set([
      "PDF_TOO_LARGE",
      "INVALID_PDF",
      "PDF_BODY_MISSING",
    ]);

    return {
      ...base,

      audit_status: allowedErrors.has(message)
        ? message.toLowerCase()
        : "fetch_failed",

      issuer_text_match: false,
      issuer_identity_status: "unverified",
      document_classification_status: "unverified",
      document_type: null,
      underlying_document_type: null,
      detected_ipo_type: null,

      manual_review_required: true,
    };
  }
}

export async function GET(request: NextRequest) {
  try {
    const auth = await requireApiRole([
      "owner",
      "admin",
    ]);

    if (!auth.authorized) {
      return auth.response;
    }

    const offset = Number(
      request.nextUrl.searchParams.get("offset") || "0"
    );

    if (
      !Number.isInteger(offset) ||
      offset < 0 ||
      offset > 10000
    ) {
      return jsonResponse(
        {
          success: false,
          error: "Invalid offset.",
        },
        400
      );
    }

    // READ-ONLY SELECT ONLY.
    const {
      data,
      error,
      count,
    } = await supabaseAdmin
      .from("ipo_source_evidence")
      .select(
        "id, issuer_name, source_url, evidence_type, validation_status, metadata",
        { count: "exact" }
      )
      .in("evidence_type", [
        "drhp_document",
        "drhp_document_ipo_type",
      ])
      .eq("validation_status", "unverified")
      .order("created_at", {
        ascending: true,
      })
      .range(
        offset,
        offset + BATCH_SIZE - 1
      );

    if (error) {
      throw new Error(error.message);
    }

    const records = (data || []) as EvidenceRecord[];

    const results: AuditResult[] = [];

    for (const record of records) {
      results.push(
        await auditEvidence(record)
      );
    }

    const issuerTextMatches = results.filter(
      (item) => item.issuer_text_match === true
    ).length;

    const documentDetected = results.filter(
      (item) => Boolean(item.document_type)
    ).length;

    const firstPageAvailable = results.filter(
      (item) =>
        item.first_page_extraction === "available"
    ).length;

    const manualReviewRequired = results.filter(
      (item) =>
        item.manual_review_required === true
    ).length;

    return jsonResponse({
      success: true,

      mode: "STRICT_READ_ONLY_DRY_RUN_V3",

      database_writes: false,
      database_updates: 0,
      database_inserts: 0,
      database_deletes: 0,

      total_matching_records: count ?? 0,
      batch_size: BATCH_SIZE,
      offset,

      checked: results.length,

      issuer_text_matches: issuerTextMatches,
      issuer_identity_verified: 0,

      first_page_extracted: firstPageAvailable,

      document_detected: documentDetected,
      document_officially_verified: 0,

      manual_review_required: manualReviewRequired,

      next_offset:
        count !== null &&
        offset + BATCH_SIZE < count
          ? offset + BATCH_SIZE
          : null,

      results,
    });
  } catch (error) {
    console.error(
      "SEBI strict evidence dry run V3 failed:",
      error
    );

    return jsonResponse(
      {
        success: false,
        error:
          "Strict evidence dry run failed. Check server logs.",
      },
      500
    );
  }
}
