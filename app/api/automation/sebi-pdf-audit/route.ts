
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

const SEBI_HOSTS = new Set([
  "www.sebi.gov.in",
  "sebi.gov.in",
]);

type EvidenceRecord = {
  id: string;
  issuer_name: string;
  source_url: string;
  evidence_type: string;
  validation_status: string;
  metadata: Record<string, unknown> | null;
};

function jsonResponse(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
    },
  });
}

function sha256(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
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
      value
        .toLowerCase()
        .replace(/&/g, " and ")
        .replace(/[^a-z0-9]+/g, " ")
        .split(/\s+/)
        .filter(
          (token) =>
            token.length > 1 &&
            !ignored.has(token)
        )
    ),
  ];
}

function isPdfIssuerMatch(
  companyName: string,
  pdfText: string
): boolean {
  const tokens = normalizeIssuerTokens(companyName);

  if (tokens.length < 2) {
    return false;
  }

  const phrase = tokens.join(" ");

  const openingText = pdfText.slice(0, 30_000);

  const normalizedText = ` ${openingText
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()} `;

  return normalizedText.includes(` ${phrase} `);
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

async function auditPdf(record: EvidenceRecord) {
  const base = {
    evidence_id: record.id,
    company_name: record.issuer_name,
    pdf_url: record.source_url,
    previous_validation_status: record.validation_status,
    old_method:
      record.metadata?.classification_method ?? null,
    old_match_result:
      record.metadata?.issuer_match_verified ?? null,
  };

  if (!isValidPdfUrl(record.source_url)) {
    return {
      ...base,
      audit_status: "rejected_pdf_url",
      issuer_match: false,
      pdf_sha256: null,
    };
  }

  try {
    const response = await fetch(record.source_url, {
      method: "GET",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; Capital360IPO/1.0)",
        Accept: "application/pdf,application/octet-stream",
        Referer: "https://www.sebi.gov.in/",
      },
    });

    if (!response.ok) {
      return {
        ...base,
        audit_status: `http_${response.status}`,
        issuer_match: false,
        pdf_sha256: null,
      };
    }

    const contentLength = Number(
      response.headers.get("content-length") || 0
    );

    if (contentLength > MAX_PDF_SIZE) {
      return {
        ...base,
        audit_status: "pdf_too_large",
        issuer_match: false,
        pdf_sha256: null,
      };
    }

    const buffer = Buffer.from(
      await response.arrayBuffer()
    );

    if (
      buffer.length < 8 ||
      buffer.length > MAX_PDF_SIZE ||
      buffer.subarray(0, 5).toString("ascii") !== "%PDF-"
    ) {
      return {
        ...base,
        audit_status: "invalid_pdf",
        issuer_match: false,
        pdf_sha256: null,
      };
    }

    let parsed;

    try {
      parsed = await pdfParse(buffer);
    } catch {
      return {
        ...base,
        audit_status: "pdf_parse_failed",
        issuer_match: false,
        pdf_sha256: sha256(buffer),
      };
    }

    const pdfText = parsed.text.slice(0, 2_000_000);

    if (!pdfText.trim()) {
      return {
        ...base,
        audit_status: "empty_pdf_text",
        issuer_match: false,
        pdf_sha256: sha256(buffer),
      };
    }

    const matched = isPdfIssuerMatch(
      record.issuer_name,
      pdfText
    );

    return {
      ...base,
      audit_status: matched
        ? "strict_issuer_match"
        : "strict_issuer_mismatch",
      issuer_match: matched,
      pdf_sha256: sha256(buffer),
      matching_method:
        "exact_issuer_phrase_in_pdf_opening_text",
    };
  } catch (error) {
    return {
      ...base,
      audit_status: "fetch_failed",
      issuer_match: false,
      error:
        error instanceof Error
          ? error.message
          : "Unknown PDF audit error",
      pdf_sha256: null,
    };
  }
}

export async function GET(request: NextRequest) {
  try {
    const auth = await requireApiRole(["owner", "admin"]);

    if (!auth.authorized) {
      return auth.response;
    }

    const offsetValue = Number(
      request.nextUrl.searchParams.get("offset") || "0"
    );

    if (
      !Number.isInteger(offsetValue) ||
      offsetValue < 0 ||
      offsetValue > 10000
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
      .range(
        offsetValue,
        offsetValue + BATCH_SIZE - 1
      );

    if (error) {
      throw new Error(error.message);
    }

    const records = (data || []) as EvidenceRecord[];

    const results = [];

    for (const record of records) {
      results.push(await auditPdf(record));
    }

    const matched = results.filter(
      (item) => item.issuer_match === true
    ).length;

    const mismatched = results.filter(
      (item) => item.audit_status === "strict_issuer_mismatch"
    ).length;

    return jsonResponse({
      success: true,
      mode: "READ_ONLY",
      database_writes: false,
      verification_updates: 0,
      publication_updates: 0,
      total_matching_records: count ?? 0,
      batch_size: BATCH_SIZE,
      offset: offsetValue,
      checked: results.length,
      matched,
      mismatched,
      next_offset:
        count !== null &&
        offsetValue + BATCH_SIZE < count
          ? offsetValue + BATCH_SIZE
          : null,
      results,
    });
  } catch (error) {
    console.error("SEBI PDF audit failed:", error);

    return jsonResponse(
      {
        success: false,
        error: "PDF audit failed. Check server logs.",
      },
      500
    );
  }
}
