import "server-only";

import { createHash } from "crypto";
import pdfParse from "pdf-parse";
import { supabaseAdmin } from "@/lib/supabase-admin";

const SEBI_URL =
  "https://www.sebi.gov.in/sebiweb/home/HomeAction.do?doListing=yes&sid=3&smid=10";

const SEBI_HOSTS = new Set(["www.sebi.gov.in", "sebi.gov.in"]);
const MAX_PAGE_SIZE = 3 * 1024 * 1024;
const MAX_PDF_SIZE = 15 * 1024 * 1024;
const VERIFIER_VERSION = "capital360ipo_pdf_verifier_v2";

// Previously generated automated evidence versions.
// Only these known verifier versions are eligible for automated reclassification.
const AUTOMATED_VERIFIER_VERSIONS = new Set([
  "capital360ipo_pdf_verifier_v1",
  "capital360ipo_pdf_verifier_v2",
]);

const SEBI_SAVE_CONCURRENCY = 8;
const SEBI_COLLECTION_LIMIT = 50;

export type IpoType = "SME" | "Mainboard";

export type DocumentType =
  | "drhp"
  | "udrhp_i"
  | "draft_abridged_prospectus"
  | "rhp"
  | "prospectus"
  | "addendum"
  | "other";

export type UnderlyingDocumentType =
  | "drhp"
  | "udrhp_i"
  | "rhp"
  | "prospectus"
  | "other";

export type Filing = {
  companyName: string;
  title: string;
  filingDate: string;
  sourceUrl: string;
};

export type PdfResult = {
  status: string;
  pdfUrl: string | null;
  pdfHash: string | null;
  ipoType: IpoType | null;
  documentType: DocumentType | null;
  underlyingDocumentType: UnderlyingDocumentType | null;
  documentClassificationStatus:
    | "unverified"
    | "verified"
    | "ambiguous"
    | "conflict";
  issuerIdentityStatus: "unverified" | "verified" | "conflict";
  validationStatus: "unverified" | "valid" | "invalid" | "conflict";
  signals: string[];
  issuerMatch: boolean;
};

export function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function cleanText(value: string): string {
  return value
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function parseDate(value: string): string | null {
  const months: Record<string, string> = {
    jan: "01",
    feb: "02",
    mar: "03",
    apr: "04",
    may: "05",
    jun: "06",
    jul: "07",
    aug: "08",
    sep: "09",
    oct: "10",
    nov: "11",
    dec: "12",
  };

  const iso = value.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);

  if (iso) {
    const date = new Date(
      Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]))
    );

    if (
      date.getUTCFullYear() === Number(iso[1]) &&
      date.getUTCMonth() + 1 === Number(iso[2]) &&
      date.getUTCDate() === Number(iso[3])
    ) {
      return `${iso[1]}-${iso[2]}-${iso[3]}`;
    }
  }

  const first = value.match(
    /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{1,2}),?\s+(\d{4})\b/i
  );

  const second = value.match(
    /\b(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{4})\b/i
  );

  const month = first
    ? months[first[1].slice(0, 3).toLowerCase()]
    : second
      ? months[second[2].slice(0, 3).toLowerCase()]
      : null;

  const day = first ? Number(first[2]) : second ? Number(second[1]) : 0;
  const year = first ? Number(first[3]) : second ? Number(second[3]) : 0;

  if (!month || !year || day < 1 || day > 31) return null;

  const date = new Date(Date.UTC(year, Number(month) - 1, day));

  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() + 1 !== Number(month) ||
    date.getUTCDate() !== day
  ) {
    return null;
  }

  return `${year}-${month}-${String(day).padStart(2, "0")}`;
}

function extractCompanyName(title: string): string {
  return cleanText(title)
    .replace(
      /\s*[-–—:]\s*(?:draft\s+)?(?:abridged\s+)?(?:red\s+herring\s+)?prospectus\b[\s\S]*$/i,
      ""
    )
    .replace(
      /\s*[\[(]?\s*(?:U?DRHP|RHP)(?:[-\s]*I{1,3})?\s*[\])]?(?:\s*advertisement)?[\s\S]*$/i,
      ""
    )
    .replace(/\s*[-–—:]\s*(?:addendum|corrigendum).*$/i, "")
    .trim();
}

function validFilingRow(row: string, title: string): boolean {
  const text = `${row} ${title}`;

  if (/\b(?:addendum|corrigendum)\b/i.test(text)) return false;

  return (
    /\b(?:U?DRHP)\b/i.test(text) ||
    /\bDraft\s+Abridged\s+Prospectus\b/i.test(text) ||
    /\bDraft\s+Red\s+Herring\s+Prospectus\b/i.test(text)
  );
}

function validDetailUrl(url: URL): boolean {
  return (
    url.protocol === "https:" &&
    SEBI_HOSTS.has(url.hostname) &&
    !url.username &&
    !url.password &&
    !url.port &&
    url.pathname.startsWith("/filings/public-issues/")
  );
}

function validPdfUrl(url: URL): boolean {
  const path = url.pathname.toLowerCase();

  return (
    url.protocol === "https:" &&
    SEBI_HOSTS.has(url.hostname) &&
    !url.username &&
    !url.password &&
    !url.port &&
    path.endsWith(".pdf") &&
    (
      path.startsWith("/sebi_data/attachdocs/") ||
      path.startsWith("/sebi_data/commondocs/") ||
      path.startsWith("/filings/public-issues/")
    )
  );
}

export function parseSebiFilings(html: string): Filing[] {
  const rows = html.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) || [];
  const filings = new Map<string, Filing>();

  for (const row of rows) {
    const rowText = cleanText(row);
    const filingDate = parseDate(rowText);

    if (!filingDate) continue;

    const links = [
      ...row.matchAll(
        /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi
      ),
    ];

    for (const link of links) {
      const title = cleanText(link[2]);

      if (!validFilingRow(rowText, title)) continue;

      try {
        const url = new URL(
          link[1].replace(/&amp;/gi, "&"),
          SEBI_URL
        );

        if (!validDetailUrl(url)) continue;

        const companyName = extractCompanyName(title);

        if (companyName.length < 3) continue;

        filings.set(url.href, {
          companyName,
          title,
          filingDate,
          sourceUrl: url.href,
        });
      } catch {
        continue;
      }
    }
  }

  return [...filings.values()];
}

async function saveRecord(
  queue: Record<string, unknown>,
  evidence: Record<string, unknown>
) {
  const { data, error } = await supabaseAdmin.rpc(
    "save_ipo_collection_record",
    {
      p_queue: queue as never,
      p_evidence: evidence as never,
    }
  );

  if (error) throw new Error(error.message);

  const result = data as {
    success?: boolean;
    queue_id?: string;
    queue_inserted?: boolean;
    evidence_inserted?: boolean;
  } | null;

  if (!result?.success || !result.queue_id) {
    throw new Error("SEBI collection RPC returned an invalid result.");
  }

  return result;
}

/**
 * STAGE 1
 * Collect SEBI listing records only.
 * Uses bounded concurrency to reduce Vercel timeout risk.
 * PDF processing is handled separately.
 */
export async function collectSebiListings() {
  const response = await fetch(SEBI_URL, {
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(10000),
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; Capital360IPO/2.0)",
      Accept: "text/html,application/xhtml+xml",
      Referer: "https://www.sebi.gov.in/",
    },
  });

  if (!response.ok) {
    throw new Error(`SEBI returned HTTP ${response.status}`);
  }

  const length = Number(response.headers.get("content-length") || 0);

  if (length > MAX_PAGE_SIZE) {
    throw new Error("SEBI listing page is too large.");
  }

  const html = await response.text();

  if (!html || html.length < 500 || html.length > MAX_PAGE_SIZE) {
    throw new Error("SEBI returned an invalid listing page.");
  }

  const filings = parseSebiFilings(html);

  if (!filings.length) {
    throw new Error(
      `No DRHP records parsed. HTML length: ${html.length}.`
    );
  }

  const batch = filings.slice(0, SEBI_COLLECTION_LIMIT);

  let inserted = 0;
  let duplicates = 0;
  let evidenceInserted = 0;
  let evidenceDuplicates = 0;
  let queueErrors = 0;

  let nextIndex = 0;

  async function worker() {
    while (true) {
      const index = nextIndex++;

      if (index >= batch.length) {
        return;
      }

      const filing = batch[index];

      try {
        const collectedAt = new Date().toISOString();

        const queueHash = sha256(
          `SEBI|${filing.sourceUrl}`
        );

        const queuePayload = {
          source_name: "SEBI",
          source_url: filing.sourceUrl,
          external_id: filing.sourceUrl,
          company_name: filing.companyName,
          ipo_type: null,
          drhp_filed_date: filing.filingDate,
          detected_status: "drhp_filed",
          raw_payload: {
            title: filing.title,
            filing_date: filing.filingDate,
            source_url: filing.sourceUrl,
            source: "SEBI",
            pdf_verification_status: "pending",
          },
          content_hash: queueHash,
          review_status: "pending",
        };

        const evidencePayload = {
          source_name: "SEBI",
          source_url: filing.sourceUrl,
          evidence_type: "drhp_filing_listing",
          field_name: "drhp_filed_date",
          field_value: filing.filingDate,
          issuer_name: filing.companyName,
          is_official_source: true,
          content_hash: sha256(
            [
              "SEBI",
              "DRHP_FILING_LISTING",
              filing.sourceUrl,
              filing.filingDate,
              filing.title,
            ].join("|")
          ),
          observed_at: collectedAt,
          metadata: {
            title: filing.title,
            listing_page: SEBI_URL,
            evidence_scope:
              "SEBI listing entry only; PDF verification is a separate stage.",
          },
        };

        const result = await saveRecord(
          queuePayload,
          evidencePayload
        );

        if (result.queue_inserted) {
          inserted++;
        } else {
          duplicates++;
        }

        if (result.evidence_inserted) {
          evidenceInserted++;
        } else {
          evidenceDuplicates++;
        }
      } catch (error) {
        queueErrors++;

        console.error(
          "SEBI filing save failed:",
          filing.companyName,
          error instanceof Error
            ? error.message
            : "Unknown error"
        );
      }
    }
  }

  const workerCount = Math.min(
    SEBI_SAVE_CONCURRENCY,
    batch.length
  );

  await Promise.all(
    Array.from({ length: workerCount }, () => worker())
  );

  return {
    success: true,
    detected: filings.length,
    processed: batch.length,
    inserted,
    duplicates,
    evidenceInserted,
    evidenceDuplicates,
    queueErrors,
    remainingInListing: Math.max(
      0,
      filings.length - batch.length
    ),
    message:
      `Detected ${filings.length}; processed ${batch.length}; ` +
      `inserted ${inserted}; duplicates ${duplicates}; ` +
      `errors ${queueErrors}. ` +
      "PDF verification has not run yet.",
  };
}

function normalizeIssuer(value: string): string {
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

  return value
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .filter((token) => token.length > 1 && !ignored.has(token))
    .join(" ")
    .trim();
}

function issuerMatches(company: string, pdfText: string): boolean {
  const expected = normalizeIssuer(company);

  if (expected.split(" ").length < 2) return false;

  const opening = ` ${normalizeIssuer(pdfText.slice(0, 30000))} `;

  return opening.includes(` ${expected} `);
}

function classifyDocument(text: string): {
  type: DocumentType | null;
  underlying: UnderlyingDocumentType | null;
  status: "verified" | "ambiguous";
  signals: string[];
} {
  const opening = text.slice(0, 30000).replace(/\s+/g, " ").toUpperCase();

  if (/\bADDENDUM\b/.test(opening)) {
    return {
      type: "addendum",
      underlying: null,
      status: "ambiguous",
      signals: [
        "ADDENDUM_FOUND",
        "UNDERLYING_DOCUMENT_NEEDS_REVIEW",
      ],
    };
  }

  const types: DocumentType[] = [];
  const signals: string[] = [];

  if (
    /\bUPDATED\s+DRAFT\s+RED\s+HERRING\s+PROSPECTUS\b/.test(opening) ||
    /\bUDRHP\s*[-–]?\s*I\b/.test(opening)
  ) {
    types.push("udrhp_i");
    signals.push("UDRHP_I_HEADING_FOUND");
  }

  if (/\bDRAFT\s+ABRIDGED\s+PROSPECTUS\b/.test(opening)) {
    types.push("draft_abridged_prospectus");
    signals.push("DRAFT_ABRIDGED_PROSPECTUS_HEADING_FOUND");
  }

  if (
    /\bDRAFT\s+RED\s+HERRING\s+PROSPECTUS\b/.test(opening) &&
    !/\bUPDATED\s+DRAFT\s+RED\s+HERRING\s+PROSPECTUS\b/.test(opening)
  ) {
    types.push("drhp");
    signals.push("DRHP_HEADING_FOUND");
  }

  if (
    /\bRED\s+HERRING\s+PROSPECTUS\b/.test(opening) &&
    !/\bDRAFT\s+RED\s+HERRING\s+PROSPECTUS\b/.test(opening) &&
    !/\bUPDATED\s+DRAFT\s+RED\s+HERRING\s+PROSPECTUS\b/.test(opening)
  ) {
    types.push("rhp");
    signals.push("RHP_HEADING_FOUND");
  }

  if (
    /\bPROSPECTUS\b/.test(opening) &&
    !/\b(?:DRAFT\s+RED\s+HERRING|UPDATED\s+DRAFT\s+RED\s+HERRING|RED\s+HERRING|DRAFT\s+ABRIDGED)\s+PROSPECTUS\b/.test(
      opening
    )
  ) {
    types.push("prospectus");
    signals.push("PROSPECTUS_HEADING_FOUND");
  }

  const unique = [...new Set(types)];

  if (unique.length !== 1) {
    return {
      type: null,
      underlying: null,
      status: "ambiguous",
      signals: unique.length
        ? [...signals, "MULTIPLE_DOCUMENT_TYPE_SIGNALS"]
        : ["NO_EXPLICIT_DOCUMENT_TYPE_HEADING"],
    };
  }

  const detectedType = unique[0];

  const underlying: UnderlyingDocumentType | null =
    detectedType === "draft_abridged_prospectus"
      ? null
      : detectedType === "addendum"
        ? null
        : detectedType;

  return {
    type: detectedType,
    underlying,
    status: "verified",
    signals,
  };
}

function classifyIpoType(text: string): {
  type: IpoType | null;
  signals: string[];
} {
  const source = text.slice(0, 30000).replace(/\s+/g, " ").toUpperCase();

  const action =
    String.raw`(?:PROPOSED\s+TO\s+BE\s+LISTED|PROPOSED\s+LISTING|TO\s+BE\s+LISTED|WILL\s+BE\s+LISTED|ARE\s+TO\s+BE\s+LISTED)`;

  const exchange =
    String.raw`(?:BSE(?:\s+LIMITED)?|BOMBAY\s+STOCK\s+EXCHANGE(?:\s+LIMITED)?|NSE(?:\s+LIMITED)?|NATIONAL\s+STOCK\s+EXCHANGE(?:\s+OF\s+INDIA)?(?:\s+LIMITED)?)`;

  const sme =
    String.raw`(?:SME\s+PLATFORM|SME\s+EXCHANGE|SME\s+SEGMENT|BSE\s+SME|NSE\s+EMERGE|EMERGE\s+PLATFORM)`;

  const main = String.raw`(?:MAIN\s+BOARD|MAINBOARD)`;

  const hasSme =
    new RegExp(
      String.raw`\b${action}\b.{0,180}\b${sme}\b.{0,120}\b${exchange}\b`
    ).test(source) ||
    new RegExp(
      String.raw`\b${action}\b.{0,180}\b${exchange}\b.{0,120}\b${sme}\b`
    ).test(source) ||
    new RegExp(
      String.raw`\b${action}\b.{0,180}\b(?:BSE\s+SME|NSE\s+EMERGE)\b`
    ).test(source);

  const hasMain =
    new RegExp(
      String.raw`\b${action}\b.{0,180}\b${main}\b.{0,120}\b${exchange}\b`
    ).test(source) ||
    new RegExp(
      String.raw`\b${action}\b.{0,180}\b${exchange}\b.{0,120}\b${main}\b`
    ).test(source);

  if (hasSme && hasMain) {
    return {
      type: null,
      signals: ["CONFLICTING_SME_MAINBOARD_SIGNALS"],
    };
  }

  if (hasSme) {
    return { type: "SME", signals: ["SME_LISTING_SIGNAL"] };
  }

  if (hasMain) {
    return { type: "Mainboard", signals: ["MAINBOARD_LISTING_SIGNAL"] };
  }

  return {
    type: null,
    signals: ["NO_EXPLICIT_IPO_TYPE_SIGNAL"],
  };
}

function emptyPdfResult(status: string): PdfResult {
  return {
    status,
    pdfUrl: null,
    pdfHash: null,
    ipoType: null,
    documentType: null,
    underlyingDocumentType: null,
    documentClassificationStatus: "unverified",
    issuerIdentityStatus: "unverified",
    validationStatus: "unverified",
    signals: [],
    issuerMatch: false,
  };
}

/**
 * STAGE 2
 * One PDF maximum per filing.
 * All external fetches have strict time limits.
 */
export async function verifySebiFiling(
  filingUrl: string,
  companyName: string
): Promise<PdfResult> {
  try {
    let detailUrl: URL;

    try {
      detailUrl = new URL(filingUrl);
    } catch {
      return emptyPdfResult("invalid_filing_url");
    }

    if (!validDetailUrl(detailUrl)) {
      return emptyPdfResult("invalid_filing_url");
    }

    const page = await fetch(detailUrl.href, {
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(8000),
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; Capital360IPO/2.0)",
        Accept: "text/html,application/xhtml+xml",
        Referer: "https://www.sebi.gov.in/",
      },
    });

    if (!page.ok) {
      return emptyPdfResult(`detail_page_http_${page.status}`);
    }

    const pageLength = Number(page.headers.get("content-length") || 0);

    if (pageLength > MAX_PAGE_SIZE) {
      return emptyPdfResult("detail_page_too_large");
    }

    const html = await page.text();

    if (!html || html.length > MAX_PAGE_SIZE) {
      return emptyPdfResult("invalid_detail_page");
    }

    const links = [
      ...html.matchAll(
        /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi
      ),
    ];

    let pdfUrl: string | null = null;

    for (const link of links) {
      try {
        const candidate = new URL(
          link[1].replace(/&amp;/gi, "&"),
          detailUrl.href
        );

        if (validPdfUrl(candidate)) {
          pdfUrl = candidate.href;
          break;
        }
      } catch {
        continue;
      }
    }

    if (!pdfUrl) {
      return emptyPdfResult("pdf_not_found");
    }

    const response = await fetch(pdfUrl, {
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(12000),
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; Capital360IPO/2.0)",
        Accept: "application/pdf,application/octet-stream",
        Referer: "https://www.sebi.gov.in/",
      },
    });

    if (!response.ok) {
      return emptyPdfResult(`pdf_http_${response.status}`);
    }

    const size = Number(response.headers.get("content-length") || 0);

    if (size > MAX_PDF_SIZE) {
      return emptyPdfResult("pdf_too_large");
    }

    const buffer = Buffer.from(await response.arrayBuffer());

    if (
      buffer.length < 8 ||
      buffer.length > MAX_PDF_SIZE ||
      buffer.subarray(0, 5).toString("ascii") !== "%PDF-"
    ) {
      return emptyPdfResult("invalid_pdf_file");
    }

    let parsed;

    try {
      parsed = await pdfParse(buffer);
    } catch (error) {
      console.error(
        "SEBI PDF parser warning:",
        error instanceof Error ? error.message : "Unknown parser error"
      );

      return emptyPdfResult("pdf_parse_failed");
    }

    const text = parsed.text.slice(0, 2_000_000);

    if (!text.trim()) {
      return emptyPdfResult("pdf_text_empty");
    }

    if (!issuerMatches(companyName, text)) {
      return {
        ...emptyPdfResult("pdf_issuer_mismatch"),
        issuerIdentityStatus: "conflict",
        validationStatus: "invalid",
      };
    }

    const document = classifyDocument(text);
    const ipo = classifyIpoType(text);

    const validationStatus =
      document.status === "verified" ? "valid" : "unverified";

    return {
      status: "pdf_processed",
      pdfUrl,
      pdfHash: sha256(buffer),
      ipoType: ipo.type,
      documentType: document.type,
      underlyingDocumentType: document.underlying,
      documentClassificationStatus: document.status,
      issuerIdentityStatus: "verified",
      validationStatus,
      signals: [...document.signals, ...ipo.signals],
      issuerMatch: true,
    };
  } catch (error) {
    console.error(
      "SEBI PDF verification error:",
      error instanceof Error ? error.message : "Unknown error"
    );

    return emptyPdfResult("pdf_fetch_failed");
  }
}

/**
 * Save verified PDF evidence.
 *
 * Automated records created by verifier v1 and v2 can be reclassified.
 * Fully unverified records can also be processed.
 * Manual or unrelated records are not overwritten.
 * IPO linking and publishing are not performed here.
 */
export async function savePdfEvidence(
  queue: {
    id: string;
    source_name: string;
    source_url: string;
    external_id: string | null;
    company_name: string;
    ipo_type: string | null;
    drhp_filed_date: string | null;
    detected_status: string | null;
    raw_payload: unknown;
    content_hash: string;
    review_status: string;
  },
  result: PdfResult
): Promise<number> {
  if (!result.pdfUrl || !result.issuerMatch) return 0;

  const queuePayload = {
    source_name: queue.source_name,
    source_url: queue.source_url,
    external_id: queue.external_id,
    company_name: queue.company_name,
    ipo_type: queue.ipo_type,
    drhp_filed_date: queue.drhp_filed_date,
    detected_status: queue.detected_status,
    raw_payload: queue.raw_payload,
    content_hash: queue.content_hash,
    review_status: queue.review_status,
  };

  const evidenceType = result.ipoType
    ? "drhp_document_ipo_type"
    : "drhp_document";

  const evidencePayload = {
    source_name: "SEBI",
    source_url: result.pdfUrl,
    evidence_type: evidenceType,
    field_name: result.ipoType ? "ipo_type" : "document_url",
    field_value: result.ipoType || result.pdfUrl,
    issuer_name: queue.company_name,
    is_official_source: true,
    content_hash: sha256(
      [
        "SEBI",
        "PDF_DOCUMENT",
        result.pdfUrl,
        result.pdfHash || "unknown",
      ].join("|")
    ),
    observed_at: new Date().toISOString(),
    metadata: {
      listing_page: queue.source_url,
      document_url: result.pdfUrl,
      document_status: result.status,
      detected_ipo_type: result.ipoType,
      classification_signals: result.signals,
      pdf_sha256: result.pdfHash,
      issuer_match_verified: true,
      classification_engine: VERIFIER_VERSION,
      document_type_detected: result.documentType,
      underlying_document_type_detected: result.underlyingDocumentType,
    },
  };

  // Save or reuse the evidence record through the existing RPC.
  const { error: rpcError } = await supabaseAdmin.rpc(
    "save_ipo_collection_record",
    {
      p_queue: queuePayload as never,
      p_evidence: evidencePayload as never,
    }
  );

  if (rpcError) {
    throw new Error(rpcError.message);
  }

  // Read only the PDF evidence attached to this queue item.
  const { data: rows, error } = await supabaseAdmin
    .from("ipo_source_evidence")
    .select(
      "id, source_url, evidence_type, metadata, validation_status, document_classification_status, issuer_identity_status"
    )
    .eq("queue_id", queue.id)
    .in("evidence_type", [
      "drhp_document",
      "drhp_document_ipo_type",
    ]);

  if (error) {
    throw new Error(error.message);
  }

  let updated = 0;

  for (const row of rows || []) {
    const metadata =
      row.metadata && typeof row.metadata === "object"
        ? (row.metadata as Record<string, unknown>)
        : {};

    const storedUrl =
      typeof metadata.document_url === "string"
        ? metadata.document_url
        : row.source_url;

    // Never update evidence belonging to another PDF.
    if (storedUrl !== result.pdfUrl) continue;

    const engine =
      typeof metadata.classification_engine === "string"
        ? metadata.classification_engine
        : null;

    // Records made by our known automated verifier versions are eligible.
    const isAutomatedRecord =
      engine !== null &&
      AUTOMATED_VERIFIER_VERSIONS.has(engine);

    // Also allow records that have never been verified in any dimension.
    const isCompletelyUnverified =
      row.validation_status === "unverified" &&
      row.document_classification_status === "unverified" &&
      row.issuer_identity_status === "unverified";

    // Manual or unrelated evidence is protected.
    if (!isAutomatedRecord && !isCompletelyUnverified) {
      continue;
    }

    const nextMetadata = {
      ...metadata,
      classification_engine: VERIFIER_VERSION,
      classification_checked_at: new Date().toISOString(),
      document_status: result.status,
      detected_ipo_type: result.ipoType,
      classification_signals: result.signals,
      pdf_sha256: result.pdfHash,
      issuer_match_verified: true,
      document_type_detected: result.documentType,
      underlying_document_type_detected:
        result.underlyingDocumentType,
    };

    const { error: updateError } = await supabaseAdmin
      .from("ipo_source_evidence")
      .update({
        document_type: result.documentType,
        underlying_document_type: result.underlyingDocumentType,
        document_classification_status:
          result.documentClassificationStatus,
        issuer_identity_status: result.issuerIdentityStatus,
        detected_ipo_type: result.ipoType,
        validation_status: result.validationStatus,
        classification_source_url: result.pdfUrl,
        metadata: nextMetadata,
      })
      .eq("id", row.id);

    if (updateError) {
      throw new Error(updateError.message);
    }

    updated++;
  }

  // Update only an unreviewed queue record with no existing IPO type.
  if (result.ipoType && queue.review_status === "pending") {
    const { error: queueUpdateError } = await supabaseAdmin
      .from("ipo_import_queue")
      .update({ ipo_type: result.ipoType })
      .eq("id", queue.id)
      .eq("review_status", "pending")
      .is("ipo_type", null);

    if (queueUpdateError) {
      throw new Error(queueUpdateError.message);
    }
  }

  return updated;
}
