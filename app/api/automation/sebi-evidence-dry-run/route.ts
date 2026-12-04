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
const FIRST_PAGE_PREVIEW_SIZE = 1200;
const MAX_TITLE_LINES = 80;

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
  | null;

type UnderlyingDocumentType =
  | "drhp"
  | "udrhp_i"
  | "rhp"
  | "prospectus"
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
  document_classification_status: "ambiguous" | "unverified";
  document_type: DocumentType;
  underlying_document_type: UnderlyingDocumentType;
  classification_note?: string;
  classification_signals?: string[];
  title_candidates?: string[];
  title_evidence_lines?: string[];
  title_search_method?: string;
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

/**
 * V7 QR instruction handling:
 *
 * If a QR instruction starts inside parentheses,
 * exclude the complete parenthetical block.
 *
 * This prevents continuation lines such as
 * "Updated Draft Red Herring Prospectus-I"
 * from being mistaken for an actual document heading.
 *
 * Lines after the closing parenthesis remain eligible
 * for title detection.
 *
 * This is a candidate detector, not verification.
 */

function isQrInstruction(line: string): boolean {
  const normalized = normalizeText(line);

  const qrSignals = [
    "qr code",
    "scan this",
    "scan to view",
    "please scan",
    "to view the updated",
    "scan the qr",
    "scan qr",
    "view the updated",
    "please scan this qr code",
  ];

  return qrSignals.some((signal) =>
    normalized.includes(signal)
  );
}

function getQrInstructionLineIndexes(
  lines: string[]
): Set<number> {
  const excluded = new Set<number>();

  for (let i = 0; i < lines.length; i++) {
    if (!isQrInstruction(lines[i])) {
      continue;
    }

    excluded.add(i);

    // Count opening and closing parentheses
    // on the QR instruction's starting line.
    let balance =
      (lines[i].match(/\(/g) || []).length -
      (lines[i].match(/\)/g) || []).length;

    // If no parenthetical block is open,
    // only the instruction line is excluded.
    if (balance <= 0) {
      continue;
    }

    // Continue excluding lines until the
    // parenthetical QR instruction is closed.
    const maxContinuation = Math.min(
      lines.length - 1,
      i + 8
    );

    for (
      let j = i + 1;
      j <= maxContinuation;
      j++
    ) {
      excluded.add(j);

      balance +=
        (lines[j].match(/\(/g) || []).length -
        (lines[j].match(/\)/g) || []).length;

      if (balance <= 0) {
        break;
      }
    }
  }

  return excluded;
}

function identifyTitleType(
  line: string
): {
  type: DocumentType;
  underlying: UnderlyingDocumentType;
  signal: string;
} | null {
  const value = normalizeText(line);

  if (!value || value.length > 150) {
    return null;
  }

  if (
    /^addendum to (the )?draft red herring prospectus$/.test(value) ||
    /^addendum to (the )?drhp$/.test(value)
  ) {
    return {
      type: "addendum",
      underlying: "drhp",
      signal: "addendum_to_drhp_title",
    };
  }

  if (
    /^addendum to (the )?red herring prospectus$/.test(value) ||
    /^addendum to (the )?rhp$/.test(value)
  ) {
    return {
      type: "addendum",
      underlying: "rhp",
      signal: "addendum_to_rhp_title",
    };
  }

  if (
    /^draft abridged prospectus(?: dated .*)?$/.test(value)
  ) {
    return {
      type: "draft_abridged_prospectus",
      underlying: null,
      signal: "exact_draft_abridged_prospectus_title",
    };
  }

  if (
    /^updated draft red herring prospectus i$/.test(value) ||
    /^updated draft red herring prospectus$/.test(value)
  ) {
    return {
      type: "udrhp_i",
      underlying: null,
      signal: "updated_draft_red_herring_title",
    };
  }

  if (
    /^draft red herring prospectus$/.test(value)
  ) {
    return {
      type: "drhp",
      underlying: null,
      signal: "exact_drhp_title",
    };
  }

  if (
    /^red herring prospectus$/.test(value)
  ) {
    return {
      type: "rhp",
      underlying: null,
      signal: "exact_rhp_title",
    };
  }

  // Generic "Prospectus" is deliberately ignored.

  return null;
}

function classifyDocumentV7(firstPageText: string): {
  document_type: DocumentType;
  underlying_document_type: UnderlyingDocumentType;
  classification_status: "ambiguous" | "unverified";
  classification_note: string;
  classification_signals: string[];
  title_candidates: string[];
  title_evidence_lines: string[];
} {
  const lines = firstPageText
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .slice(0, MAX_TITLE_LINES);

  const qrInstructionLines =
    getQrInstructionLineIndexes(lines);

  const found = new Map<
    string,
    {
      type: DocumentType;
      underlying: UnderlyingDocumentType;
      signal: string;
      evidence: string;
    }
  >();

  for (let i = 0; i < lines.length; i++) {
    if (qrInstructionLines.has(i)) {
      continue;
    }

    const current = lines[i];
    const candidates = [current];

    if (i + 1 < lines.length) {
      const next = lines[i + 1];

      if (
        !qrInstructionLines.has(i + 1) &&
        current.length < 100 &&
        next.length < 100
      ) {
        candidates.push(`${current} ${next}`);
      }
    }

    for (const candidateLine of candidates) {
      const result = identifyTitleType(candidateLine);

      if (!result) continue;

      const key = result.type || "unknown";

      found.set(key, {
        ...result,
        evidence: candidateLine,
      });
    }
  }

  const matches = [...found.values()];

  if (matches.length === 0) {
    return {
      document_type: null,
      underlying_document_type: null,
      classification_status: "unverified",
      classification_note:
        "No reliable exact document heading was identified. Complete parenthetical QR instruction blocks were excluded from title detection. Generic Prospectus text is ignored. Manual review required.",
      classification_signals: [],
      title_candidates: [],
      title_evidence_lines: [],
    };
  }

  if (matches.length > 1) {
    return {
      document_type: null,
      underlying_document_type: null,
      classification_status: "ambiguous",
      classification_note:
        "Multiple different document title candidates were found. Manual review required.",
      classification_signals: matches.map(
        (item) => item.signal
      ),
      title_candidates: matches.map(
        (item) => item.type || "unknown"
      ),
      title_evidence_lines: matches.map(
        (item) => item.evidence
      ),
    };
  }

  const match = matches[0];

  return {
    document_type: match.type,
    underlying_document_type: match.underlying,
    classification_status: "unverified",
    classification_note:
      "A possible exact document heading was found. It is only a candidate and is not officially verified. Manual review required.",
    classification_signals: [match.signal],
    title_candidates: [match.type || "unknown"],
    title_evidence_lines: [match.evidence],
  };
}

function detectIpoType(firstPageText: string): {
  candidate: "Mainboard" | "SME" | null;
  status: "candidate_only" | "conflict" | "not_explicit";
  signals: string[];
} {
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
    const match = firstPageText.match(pattern);

    if (match) signals.push(`SME:${match[0]}`);

    return Boolean(match);
  });

  const hasMainboard = mainboardPatterns.some((pattern) => {
    const match = firstPageText.match(pattern);

    if (match) signals.push(`Mainboard:${match[0]}`);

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

    const classification = classifyDocumentV7(
      firstPageText
    );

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

      title_candidates:
        classification.title_candidates,

      title_evidence_lines:
        classification.title_evidence_lines,

      title_search_method:
        "first_page_exact_line_adjacent_line_complete_parenthetical_qr_exclusion_v7",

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

    // STRICT READ-ONLY SELECT.
    // No INSERT, UPDATE, DELETE, or RPC calls.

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
      results.push(await auditEvidence(record));
    }

    const issuerTextMatches = results.filter(
      (item) => item.issuer_text_match
    ).length;

    const documentDetected = results.filter(
      (item) => Boolean(item.document_type)
    ).length;

    const firstPageAvailable = results.filter(
      (item) =>
        item.first_page_extraction === "available"
    ).length;

    const ambiguousTitles = results.filter(
      (item) =>
        item.document_classification_status === "ambiguous"
    ).length;

    return jsonResponse({
      success: true,

      mode: "STRICT_READ_ONLY_DRY_RUN_V7",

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
      ambiguous_title_results: ambiguousTitles,

      manual_review_required: results.length,

      next_offset:
        count !== null &&
        offset + BATCH_SIZE < count
          ? offset + BATCH_SIZE
          : null,

      results,
    });
  } catch (error) {
    console.error(
      "SEBI strict evidence dry run V7 failed:",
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
