
import "server-only";

import { createHash } from "crypto";
import pdfParse from "pdf-parse";
import { NextRequest, NextResponse } from "next/server";

import { supabaseAdmin } from "@/lib/supabase-admin";
import { requireApiRole } from "@/lib/require-api-role";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_PDF_SIZE = 15 * 1024 * 1024;
const BATCH_SIZE = 5;
const MAX_TEXT_SIZE = 2_000_000;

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

function jsonResponse(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
    },
  });
}

function sha256(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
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
            token.length > 1 && !ignored.has(token)
        )
    ),
  ];
}

function isIssuerMatch(
  issuerName: string,
  pdfText: string
): boolean {
  const tokens = normalizeIssuerTokens(issuerName);

  if (tokens.length < 2) return false;

  const phrase = tokens.join(" ");
  const openingText = normalizeText(
    pdfText.slice(0, 30_000)
  );

  return ` ${openingText} `.includes(` ${phrase} `);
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

      if (done) break;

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

function detectUnderlyingDocument(
  text: string
): UnderlyingDocumentType {
  const udrhpPattern =
    /\bupdated\s+draft\s+red\s+herring\s+prospectus\s*[-–]?\s*i\b|\budrhp\s*[-–]?\s*i\b/i;

  const drhpPattern =
    /\bdraft\s+red\s+herring\s+prospectus\b|\bdrhp\b/i;

  const rhpPattern =
    /\bred\s+herring\s+prospectus\b|\brhp\b/i;

  const prospectusPattern =
    /\bprospectus\b/i;

  if (udrhpPattern.test(text)) return "udrhp_i";

  if (drhpPattern.test(text)) return "drhp";

  if (rhpPattern.test(text)) return "rhp";

  if (prospectusPattern.test(text)) return "prospectus";

  return null;
}

function classifyDocument(pdfText: string): {
  document_type: DocumentType;
  underlying_document_type: UnderlyingDocumentType;
  classification_status:
    | "verified"
    | "ambiguous"
    | "unverified";
  classification_signals: string[];
} {
  const text = pdfText.slice(0, 100_000);

  const signals: string[] = [];

  const abridgedPattern =
    /\bdraft\s+abridged\s+prospectus\b|\babridged\s+prospectus\b/i;

  const udrhpPattern =
    /\bupdated\s+draft\s+red\s+herring\s+prospectus\s*[-–]?\s*i\b|\budrhp\s*[-–]?\s*i\b/i;

  const drhpPattern =
    /\bdraft\s+red\s+herring\s+prospectus\b|\bdrhp\b/i;

  const rhpPattern =
    /\bred\s+herring\s+prospectus\b|\brhp\b/i;

  const prospectusPattern =
    /\bprospectus\b/i;

  const addendumPattern = /\baddendum\b/i;

  const underlying = detectUnderlyingDocument(text);

  let documentType: DocumentType = null;

  let status: "verified" | "ambiguous" | "unverified" =
    "unverified";

  if (abridgedPattern.test(text)) {
    documentType = "draft_abridged_prospectus";
    signals.push("abridged_prospectus_phrase");

    if (underlying) {
      signals.push(`underlying_${underlying}_phrase`);
    }

    status = "verified";
  } else if (udrhpPattern.test(text)) {
    documentType = "udrhp_i";
    signals.push("udrhp_i_phrase");
    status = "verified";
  } else if (drhpPattern.test(text)) {
    documentType = "drhp";
    signals.push("drhp_phrase");
    status = "verified";
  } else if (rhpPattern.test(text)) {
    documentType = "rhp";
    signals.push("rhp_phrase");
    status = "verified";
  } else if (prospectusPattern.test(text)) {
    documentType = "prospectus";
    signals.push("prospectus_phrase");
    status = "verified";
  }

  if (addendumPattern.test(text)) {
    signals.push("addendum_phrase");

    if (documentType) {
      status = "ambiguous";
    } else {
      documentType = "addendum";
      status = "verified";
    }
  }

  if (!documentType) {
    signals.push("document_type_not_explicit");
  }

  return {
    document_type: documentType,
    underlying_document_type: underlying,
    classification_status: status,
    classification_signals: signals,
  };
}

function detectIpoType(pdfText: string): {
  detected_ipo_type: "Mainboard" | "SME" | null;
  ipo_type_status: "explicit" | "conflict" | "not_explicit";
  ipo_type_signals: string[];
} {
  const text = pdfText.slice(0, 100_000);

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

    if (match) signals.push(`SME:${match[0]}`);

    return Boolean(match);
  });

  const hasMainboard = mainboardPatterns.some((pattern) => {
    const match = text.match(pattern);

    if (match) signals.push(`Mainboard:${match[0]}`);

    return Boolean(match);
  });

  if (hasSme && hasMainboard) {
    return {
      detected_ipo_type: null,
      ipo_type_status: "conflict",
      ipo_type_signals: signals,
    };
  }

  if (hasSme) {
    return {
      detected_ipo_type: "SME",
      ipo_type_status: "explicit",
      ipo_type_signals: signals,
    };
  }

  if (hasMainboard) {
    return {
      detected_ipo_type: "Mainboard",
      ipo_type_status: "explicit",
      ipo_type_signals: signals,
    };
  }

  return {
    detected_ipo_type: null,
    ipo_type_status: "not_explicit",
    ipo_type_signals: [],
  };
}

async function auditEvidence(record: EvidenceRecord) {
  const base = {
    evidence_id: record.id,
    issuer_name: record.issuer_name,
    source_url: record.source_url,
    previous_validation_status: record.validation_status,
    previous_document_status:
      record.metadata?.document_status ?? null,
  };

  if (!record.source_url || !isValidPdfUrl(record.source_url)) {
    return {
      ...base,
      audit_status: "rejected_pdf_url",
      issuer_identity_status: "unverified",
      document_classification_status: "unverified",
      document_type: null,
      underlying_document_type: null,
      detected_ipo_type: null,
    };
  }

  if (!record.issuer_name) {
    return {
      ...base,
      audit_status: "issuer_name_missing",
      issuer_identity_status: "unverified",
      document_classification_status: "unverified",
      document_type: null,
      underlying_document_type: null,
      detected_ipo_type: null,
    };
  }

  try {
    const buffer = await downloadPdf(record.source_url);

    let parsed;

    try {
      parsed = await pdfParse(buffer);
    } catch {
      return {
        ...base,
        audit_status: "pdf_parse_failed",
        issuer_identity_status: "unverified",
        document_classification_status: "unverified",
        document_type: null,
        underlying_document_type: null,
        detected_ipo_type: null,
        pdf_sha256: sha256(buffer),
      };
    }

    const pdfText = parsed.text.slice(0, MAX_TEXT_SIZE);

    if (!pdfText.trim()) {
      return {
        ...base,
        audit_status: "empty_pdf_text",
        issuer_identity_status: "unverified",
        document_classification_status: "unverified",
        document_type: null,
        underlying_document_type: null,
        detected_ipo_type: null,
        pdf_sha256: sha256(buffer),
      };
    }

    const issuerMatch = isIssuerMatch(
      record.issuer_name,
      pdfText
    );

    const classification = classifyDocument(pdfText);
    const ipoType = detectIpoType(pdfText);

    return {
      ...base,
      audit_status: issuerMatch
        ? "issuer_match"
        : "issuer_mismatch",

      issuer_identity_status: issuerMatch
        ? "verified"
        : "conflict",

      document_classification_status: issuerMatch
        ? classification.classification_status
        : "unverified",

      document_type: issuerMatch
        ? classification.document_type
        : null,

      underlying_document_type: issuerMatch
        ? classification.underlying_document_type
        : null,

      detected_ipo_type: issuerMatch
        ? ipoType.detected_ipo_type
        : null,

      ipo_type_status: issuerMatch
        ? ipoType.ipo_type_status
        : "not_explicit",

      classification_signals:
        classification.classification_signals,

      ipo_type_signals: ipoType.ipo_type_signals,

      classification_source_url:
        classification.document_type
          ? record.source_url
          : null,

      pdf_sha256: sha256(buffer),

      matching_method:
        "exact_issuer_phrase_in_pdf_opening_text",
    };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "UNKNOWN_ERROR";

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

      issuer_identity_status: "unverified",
      document_classification_status: "unverified",
      document_type: null,
      underlying_document_type: null,
      detected_ipo_type: null,
    };
  }
}

export async function GET(request: NextRequest) {
  try {
    const auth = await requireApiRole(["owner", "admin"]);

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

    const { data, error, count } = await supabaseAdmin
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
      .order("created_at", { ascending: true })
      .range(offset, offset + BATCH_SIZE - 1);

    if (error) {
      throw new Error(error.message);
    }

    const records = (data || []) as EvidenceRecord[];

    const results = [];

    for (const record of records) {
      results.push(await auditEvidence(record));
    }

    const issuerMatches = results.filter(
      (item) => item.issuer_identity_status === "verified"
    ).length;

    const issuerMismatches = results.filter(
      (item) => item.issuer_identity_status === "conflict"
    ).length;

    const classified = results.filter(
      (item) =>
        item.document_classification_status === "verified"
    ).length;

    return jsonResponse({
      success: true,
      mode: "READ_ONLY_DRY_RUN",
      database_writes: false,
      database_updates: 0,
      database_inserts: 0,
      database_deletes: 0,

      total_matching_records: count ?? 0,
      batch_size: BATCH_SIZE,
      offset,
      checked: results.length,

      issuer_matches: issuerMatches,
      issuer_mismatches: issuerMismatches,
      document_classified: classified,

      next_offset:
        count !== null && offset + BATCH_SIZE < count
          ? offset + BATCH_SIZE
          : null,

      results,
    });
  } catch (error) {
    console.error("SEBI evidence dry run failed:", error);

    return jsonResponse(
      {
        success: false,
        error: "Evidence dry run failed. Check server logs.",
      },
      500
    );
  }
}
