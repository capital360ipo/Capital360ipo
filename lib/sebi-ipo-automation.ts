
import "server-only";

import { createHash } from "crypto";
import pdfParse from "pdf-parse";
import { supabaseAdmin } from "@/lib/supabase-admin";

const SEBI_URL =
  "https://www.sebi.gov.in/sebiweb/home/HomeAction.do?doListing=yes&sid=3&smid=10";

const HOSTS = new Set(["www.sebi.gov.in", "sebi.gov.in"]);
const VERSION = "capital360ipo_pdf_verifier_v8";
const MAX_PAGE = 3 * 1024 * 1024;
const MAX_PDF = 15 * 1024 * 1024;
const MAX_CANDIDATES = 8;
const MAX_SCAN = 45 * 1024 * 1024;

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
  documentType: DocumentType;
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

type Candidate = { url: string; label: string };

const hash = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");

function clean(value: string) {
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
    jan: "01", feb: "02", mar: "03", apr: "04",
    may: "05", jun: "06", jul: "07", aug: "08",
    sep: "09", oct: "10", nov: "11", dec: "12",
  };

  const iso = value.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);

  if (iso) {
    const d = new Date(Date.UTC(+iso[1], +iso[2] - 1, +iso[3]));

    if (
      d.getUTCFullYear() === +iso[1] &&
      d.getUTCMonth() + 1 === +iso[2] &&
      d.getUTCDate() === +iso[3]
    ) {
      return `${iso[1]}-${iso[2]}-${iso[3]}`;
    }
  }

  const a = value.match(
    /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{1,2}),?\s+(\d{4})\b/i
  );

  const b = value.match(
    /\b(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{4})\b/i
  );

  const m = a
    ? months[a[1].slice(0, 3).toLowerCase()]
    : b
      ? months[b[2].slice(0, 3).toLowerCase()]
      : null;

  const day = a ? +a[2] : b ? +b[1] : 0;
  const year = a ? +a[3] : b ? +b[3] : 0;

  if (!m || day < 1 || day > 31 || !year) return null;

  const d = new Date(Date.UTC(year, +m - 1, day));

  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() + 1 !== +m ||
    d.getUTCDate() !== day
  ) {
    return null;
  }

  return `${year}-${m}-${String(day).padStart(2, "0")}`;
}

function classifyTitle(title: string): DocumentType | null {
  const t = title.replace(/\s+/g, " ").trim();

  if (/\b(corrigendum|addendum)\b/i.test(t)) return "addendum";

  if (
    /\bUPDATED\s+DRAFT\s+RED\s+HERRING\s+PROSPECTUS\b/i.test(t) ||
    /\bUDRHP\s*[-–_]?\s*I\b/i.test(t)
  ) {
    return "udrhp_i";
  }

  if (/\bDRAFT\s+ABRIDGED\s+PROSPECTUS\b/i.test(t)) {
    return "draft_abridged_prospectus";
  }

  if (
    /\bDRAFT\s+RED\s+HERRING\s+PROSPECTUS\b/i.test(t) ||
    /\bDRHP\b/i.test(t)
  ) {
    return "drhp";
  }

  if (
    /\bRED\s+HERRING\s+PROSPECTUS\b/i.test(t) ||
    /\bRHP\b/i.test(t)
  ) {
    return "rhp";
  }

  if (/\bPROSPECTUS\b/i.test(t)) return "prospectus";

  return null;
}

function companyFromTitle(title: string): string {
  return clean(title)
    .replace(/\s*[-–—:]\s*(corrigendum|addendum).*$/i, "")
    .replace(
      /\s*[-–—:]\s*(updated\s+)?(draft\s+)?(abridged\s+)?(red\s+)?(herring\s+)?prospectus\b[\s\S]*$/i,
      ""
    )
    .replace(
      /\s*[\[(]?\s*(UDRHP|DRHP|RHP)([-\s]*I{1,3})?[\])]?(?:\s+advertisement)?[\s\S]*$/i,
      ""
    )
    .trim();
}

function validDetail(url: URL) {
  return (
    url.protocol === "https:" &&
    HOSTS.has(url.hostname) &&
    !url.username &&
    !url.password &&
    !url.port &&
    url.pathname.startsWith("/filings/public-issues/")
  );
}

function validPdf(url: URL) {
  const p = url.pathname.toLowerCase();

  return (
    url.protocol === "https:" &&
    HOSTS.has(url.hostname) &&
    !url.username &&
    !url.password &&
    !url.port &&
    p.endsWith(".pdf") &&
    (
      p.startsWith("/sebi_data/attachdocs/") ||
      p.startsWith("/sebi_data/commondocs/") ||
      p.startsWith("/filings/public-issues/")
    )
  );
}

export function parseSebiFilings(html: string): Filing[] {
  const rows = html.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) || [];
  const found = new Map<string, Filing>();

  for (const row of rows) {
    const date = parseDate(clean(row));
    if (!date) continue;

    const links = [
      ...row.matchAll(
        /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi
      ),
    ];

    for (const link of links) {
      const title = clean(link[2]);
      const documentType = classifyTitle(title);

      if (!documentType) continue;

      try {
        const url = new URL(link[1].replace(/&amp;/gi, "&"), SEBI_URL);

        if (!validDetail(url)) continue;

        const companyName = companyFromTitle(title);
        if (companyName.length < 3) continue;

        found.set(url.href, {
          companyName,
          title,
          filingDate: date,
          sourceUrl: url.href,
          documentType,
        });
      } catch {
        // Ignore malformed external links.
      }
    }
  }

  return [...found.values()];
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
    throw new Error("Collection RPC returned an invalid result.");
  }

  return result;
}

function stageFor(type: DocumentType): string | null {
  if (type === "drhp") return "drhp_filed";
  if (type === "udrhp_i") return "udrhp_filed";
  if (type === "rhp") return "rhp_filed";

  return null;
}

export async function collectSebiListings() {
  const response = await fetch(SEBI_URL, {
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(10000),
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; Capital360IPO/5.0)",
      Accept: "text/html,application/xhtml+xml",
      Referer: "https://www.sebi.gov.in/",
    },
  });

  if (!response.ok) {
    throw new Error(`SEBI HTTP ${response.status}`);
  }

  const size = Number(response.headers.get("content-length") || 0);

  if (size > MAX_PAGE) {
    throw new Error("SEBI page too large.");
  }

  const html = await response.text();

  if (!html || html.length < 500 || html.length > MAX_PAGE) {
    throw new Error("Invalid SEBI listing page.");
  }

  const filings = parseSebiFilings(html);

  if (!filings.length) {
    throw new Error("No SEBI filing records parsed.");
  }

  const batch = filings.slice(0, 50);

  let inserted = 0;
  let duplicates = 0;
  let evidenceInserted = 0;
  let evidenceDuplicates = 0;
  let errors = 0;
  let index = 0;

  async function worker() {
    while (true) {
      const i = index++;
      if (i >= batch.length) return;

      const filing = batch[i];

      try {
        const queueHash = hash(
          `SEBI|${filing.sourceUrl}|${filing.documentType}`
        );

        const collectedAt = new Date().toISOString();

        const queue = {
          source_name: "SEBI",
          source_url: filing.sourceUrl,
          external_id: filing.sourceUrl,
          company_name: filing.companyName,
          ipo_type: null,
          drhp_filed_date:
            filing.documentType === "drhp"
              ? filing.filingDate
              : null,
          detected_status:
            stageFor(filing.documentType) || "document_detected",
          raw_payload: {
            title: filing.title,
            filing_date: filing.filingDate,
            source_url: filing.sourceUrl,
            source: "SEBI",
            document_type: filing.documentType,
            pdf_verification_status: "pending",
            verifier_version: VERSION,
          },
          content_hash: queueHash,
          review_status: "pending",
        };

        const evidence = {
          source_name: "SEBI",
          source_url: filing.sourceUrl,
          evidence_type: "sebi_filing_listing",
          field_name: "filing_date",
          field_value: filing.filingDate,
          issuer_name: filing.companyName,
          is_official_source: true,
          content_hash: hash(
            `SEBI|${filing.documentType}|${filing.sourceUrl}|${filing.filingDate}|${filing.title}`
          ),
          observed_at: collectedAt,
          metadata: {
            title: filing.title,
            listing_page: SEBI_URL,
            document_type: filing.documentType,
            listing_entry_only: true,
            verifier_version: VERSION,
          },
        };

        const result = await saveRecord(queue, evidence);

        if (result.queue_inserted) inserted++;
        else duplicates++;

        if (result.evidence_inserted) evidenceInserted++;
        else evidenceDuplicates++;
      } catch (error) {
        errors++;

        console.error(
          "SEBI filing save failed:",
          filing.companyName,
          error
        );
      }
    }
  }

  await Promise.all(
    Array.from(
      { length: Math.min(8, batch.length) },
      () => worker()
    )
  );

  return {
    success: errors === 0,
    detected: filings.length,
    processed: batch.length,
    inserted,
    duplicates,
    evidenceInserted,
    evidenceDuplicates,
    queueErrors: errors,
    remainingInListing: Math.max(0, filings.length - batch.length),
    documentCounts: {
      drhp: filings.filter(x => x.documentType === "drhp").length,
      udrhp: filings.filter(x => x.documentType === "udrhp_i").length,
      rhp: filings.filter(x => x.documentType === "rhp").length,
      abridged: filings.filter(
        x => x.documentType === "draft_abridged_prospectus"
      ).length,
      addendum: filings.filter(x => x.documentType === "addendum").length,
    },
  };
}

function normalizeIssuer(value: string) {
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
    .filter(x => x.length > 1 && !ignored.has(x))
    .join(" ")
    .trim();
}

function issuerMatches(company: string, text: string) {
  const expected = normalizeIssuer(company);
  const actual = ` ${normalizeIssuer(text)} `;
  const words = expected.split(" ").filter(Boolean);

  return (
    expected.length >= 8 &&
    words.length >= 2 &&
    actual.includes(` ${expected} `)
  );
}

function extractCandidates(
  html: string,
  detailUrl: URL
): Candidate[] {
  const links = [
    ...html.matchAll(
      /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi
    ),
  ];

  const found = new Map<string, Candidate>();

  for (const link of links) {
    try {
      const url = new URL(
        link[1].replace(/&amp;/gi, "&"),
        detailUrl.href
      );

      if (!validPdf(url)) continue;

      const pos = link.index ?? 0;

      const context = html.slice(
        Math.max(0, pos - 250),
        Math.min(html.length, pos + link[0].length + 400)
      );

      found.set(url.href, {
        url: url.href,
        label: clean(`${link[2]} ${context}`),
      });
    } catch {
      // Ignore malformed links.
    }
  }

  return [...found.values()];
}


function classifyDocument(text: string): {
  type: DocumentType | null;
  underlying: UnderlyingDocumentType | null;
  status: "verified" | "ambiguous";
  signals: string[];
} {
  const opening = text
    .slice(0, 50000)
    .replace(/\s+/g, " ")
    .toUpperCase();

  if (/\b(CORRIGENDUM|ADDENDUM)\b/.test(opening)) {
    return {
      type: "addendum",
      underlying: null,
      status: "ambiguous",
      signals: ["ADDENDUM_OR_CORRIGENDUM_SIGNAL"],
    };
  }

  const hasUdrhp =
    /\bUPDATED\s+DRAFT\s+RED\s+HERRING\s+PROSPECTUS\b/.test(opening) ||
    /\bUDRHP[\s_-]*I\b/.test(opening);

  const hasAbridged =
    /\bDRAFT\s+ABRIDGED\s+PROSPECTUS\b/.test(opening);

  const hasDrhp =
    /\bDRAFT\s+RED\s+HERRING\s+PROSPECTUS\b/.test(opening) &&
    !/\bUPDATED\s+DRAFT\s+RED\s+HERRING\s+PROSPECTUS\b/.test(opening);

  const hasRhp =
    /\bRED\s+HERRING\s+PROSPECTUS\b/.test(opening) &&
    !/\bDRAFT\s+RED\s+HERRING\s+PROSPECTUS\b/.test(opening) &&
    !/\bUPDATED\s+DRAFT\s+RED\s+HERRING\s+PROSPECTUS\b/.test(opening);

  const signals: string[] = [];

  if (hasUdrhp) signals.push("UDRHP_I_EXPLICIT_HEADING");
  if (hasAbridged) signals.push("DRAFT_ABRIDGED_PROSPECTUS_EXPLICIT_HEADING");
  if (hasDrhp) signals.push("DRHP_EXPLICIT_HEADING");
  if (hasRhp) signals.push("RHP_EXPLICIT_HEADING");

  if (hasUdrhp && hasAbridged && !hasDrhp && !hasRhp) {
    return {
      type: "draft_abridged_prospectus",
      underlying: "udrhp_i",
      status: "verified",
      signals: [
        ...signals,
        "RECOGNIZED_UDRHP_I_ABRIDGED_PROSPECTUS_RELATIONSHIP",
        "PRIMARY_DOCUMENT_DRAFT_ABRIDGED_PROSPECTUS",
        "UNDERLYING_DOCUMENT_UDRHP_I",
      ],
    };
  }

  if (hasAbridged && hasDrhp && !hasUdrhp && !hasRhp) {
    return {
      type: "draft_abridged_prospectus",
      underlying: "drhp",
      status: "verified",
      signals: [
        ...signals,
        "RECOGNIZED_DRHP_ABRIDGED_PROSPECTUS_RELATIONSHIP",
        "PRIMARY_DOCUMENT_DRAFT_ABRIDGED_PROSPECTUS",
        "UNDERLYING_DOCUMENT_DRHP",
      ],
    };
  }

  if (hasAbridged && !hasUdrhp && !hasDrhp && !hasRhp) {
    return {
      type: "draft_abridged_prospectus",
      underlying: null,
      status: "verified",
      signals: [
        ...signals,
        "STANDALONE_DRAFT_ABRIDGED_PROSPECTUS",
      ],
    };
  }

  const types: DocumentType[] = [];

  if (hasUdrhp) types.push("udrhp_i");
  if (hasDrhp) types.push("drhp");
  if (hasRhp) types.push("rhp");

  const unique = [...new Set(types)];

  if (unique.length !== 1 || hasAbridged) {
    return {
      type: null,
      underlying: null,
      status: "ambiguous",
      signals: unique.length || hasAbridged
        ? [...signals, "MULTIPLE_OR_UNRELATED_DOCUMENT_TYPES"]
        : ["NO_UNAMBIGUOUS_DOCUMENT_HEADING"],
    };
  }

  const type = unique[0];

  if (!type) {
    return {
      type: null,
      underlying: null,
      status: "ambiguous",
      signals: ["NO_UNAMBIGUOUS_DOCUMENT_HEADING"],
    };
  }

  const underlying: UnderlyingDocumentType =
    type === "drhp" || type === "udrhp_i" || type === "rhp"
      ? type
      : "other";

  return {
    type,
    underlying,
    status: "verified",
    signals,
  };
}
{
  const opening = text
    .slice(0, 50000)
    .replace(/\s+/g, " ")
    .toUpperCase();

  if (/\b(CORRIGENDUM|ADDENDUM)\b/.test(opening)) {
    return {
      type: "addendum",
      underlying: null,
      status: "ambiguous",
      signals: ["ADDENDUM_OR_CORRIGENDUM_SIGNAL"],
    };
  }

  const hasUdrhp =
    /\bUPDATED\s+DRAFT\s+RED\s+HERRING\s+PROSPECTUS\b/.test(opening) ||
    /\bUDRHP[\s_-]*I\b/.test(opening);

  const hasAbridged =
    /\bDRAFT\s+ABRIDGED\s+PROSPECTUS\b/.test(opening);

  const hasDrhp =
    /\bDRAFT\s+RED\s+HERRING\s+PROSPECTUS\b/.test(opening) &&
    !/\bUPDATED\s+DRAFT\s+RED\s+HERRING\s+PROSPECTUS\b/.test(opening);

  const hasRhp =
    /\bRED\s+HERRING\s+PROSPECTUS\b/.test(opening) &&
    !/\bDRAFT\s+RED\s+HERRING\s+PROSPECTUS\b/.test(opening) &&
    !/\bUPDATED\s+DRAFT\s+RED\s+HERRING\s+PROSPECTUS\b/.test(opening);

  const signals: string[] = [];

  if (hasUdrhp) signals.push("UDRHP_I_EXPLICIT_HEADING");
  if (hasAbridged) signals.push("DRAFT_ABRIDGED_PROSPECTUS_EXPLICIT_HEADING");
  if (hasDrhp) signals.push("DRHP_EXPLICIT_HEADING");
  if (hasRhp) signals.push("RHP_EXPLICIT_HEADING");

  if (hasUdrhp && hasAbridged && !hasDrhp && !hasRhp) {
    return {
      type: "draft_abridged_prospectus",
      underlying: "udrhp_i",
      status: "verified",
      signals: [
        ...signals,
        "RECOGNIZED_UDRHP_I_ABRIDGED_PROSPECTUS_RELATIONSHIP",
        "PRIMARY_DOCUMENT_DRAFT_ABRIDGED_PROSPECTUS",
        "UNDERLYING_DOCUMENT_UDRHP_I",
      ],
    };
  }

  if (hasAbridged && hasDrhp && !hasUdrhp && !hasRhp) {
    return {
      type: "draft_abridged_prospectus",
      underlying: "drhp",
      status: "verified",
      signals: [
        ...signals,
        "RECOGNIZED_DRHP_ABRIDGED_PROSPECTUS_RELATIONSHIP",
        "PRIMARY_DOCUMENT_DRAFT_ABRIDGED_PROSPECTUS",
        "UNDERLYING_DOCUMENT_DRHP",
      ],
    };
  }

  if (hasAbridged && !hasUdrhp && !hasDrhp && !hasRhp) {
    return {
      type: "draft_abridged_prospectus",
      underlying: null,
      status: "verified",
      signals: [
        ...signals,
        "STANDALONE_DRAFT_ABRIDGED_PROSPECTUS",
      ],
    };
  }

  const types: DocumentType[] = [];

  if (hasUdrhp) types.push("udrhp_i");
  if (hasDrhp) types.push("drhp");
  if (hasRhp) types.push("rhp");

  const unique = [...new Set(types)];

  if (unique.length !== 1 || hasAbridged) {
    return {
      type: null,
      underlying: null,
      status: "ambiguous",
      signals: unique.length || hasAbridged
        ? [...signals, "MULTIPLE_OR_UNRELATED_DOCUMENT_TYPES"]
        : ["NO_UNAMBIGUOUS_DOCUMENT_HEADING"],
    };
  }

  const type = unique[0];

  return {
    type,
    underlying: type,
    status: "verified",
    signals,
  };
}

function classifyIpoType(text: string): {
  type: IpoType | null;
  signals: string[];
} {
  const s = text
    .slice(0, 50000)
    .replace(/\s+/g, " ")
    .toUpperCase();

  const sme =
    /\b(BSE\s+SME|NSE\s+EMERGE|SME\s+PLATFORM|SME\s+EXCHANGE)\b/.test(s);

  const main = /\b(MAIN\s+BOARD|MAINBOARD)\b/.test(s);

  if (sme && main) {
    return {
      type: null,
      signals: ["CONFLICTING_BOARD_SIGNALS"],
    };
  }

  if (sme) {
    return { type: "SME", signals: ["SME_BOARD_SIGNAL"] };
  }

  if (main) {
    return { type: "Mainboard", signals: ["MAINBOARD_SIGNAL"] };
  }

  return {
    type: null,
    signals: ["NO_EXPLICIT_BOARD_SIGNAL"],
  };
}

function emptyResult(status: string): PdfResult {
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

async function fetchPdf(candidate: Candidate): Promise<Buffer | null> {
  try {
    const candidateUrl = new URL(candidate.url);

    if (!validPdf(candidateUrl)) return null;

    const response = await fetch(candidateUrl.href, {
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(12000),
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; Capital360IPO/5.0)",
        Accept: "application/pdf,application/octet-stream",
        Referer: "https://www.sebi.gov.in/",
      },
    });

    if (!response.ok) return null;

    const size = Number(
      response.headers.get("content-length") || 0
    );

    if (size > MAX_PDF) return null;

    const buffer = Buffer.from(await response.arrayBuffer());

    if (
      buffer.length < 8 ||
      buffer.length > MAX_PDF ||
      buffer.subarray(0, 5).toString("ascii") !== "%PDF-"
    ) {
      return null;
    }

    return buffer;
  } catch {
    return null;
  }
}

export async function verifySebiFiling(
  filingUrl: string,
  companyName: string
): Promise<PdfResult> {
  try {
    const detailUrl = new URL(filingUrl);

    if (!validDetail(detailUrl)) {
      return emptyResult("invalid_filing_url");
    }

    const page = await fetch(detailUrl.href, {
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; Capital360IPO/5.0)",
        Accept: "text/html,application/xhtml+xml",
        Referer: "https://www.sebi.gov.in/",
      },
    });

    if (!page.ok) {
      return emptyResult(`detail_page_http_${page.status}`);
    }

    const pageSize = Number(
      page.headers.get("content-length") || 0
    );

    if (pageSize > MAX_PAGE) {
      return emptyResult("detail_page_too_large");
    }

    const html = await page.text();

    if (!html || html.length > MAX_PAGE) {
      return emptyResult("invalid_detail_page");
    }

    const candidates = extractCandidates(html, detailUrl);

    if (!candidates.length) {
      return emptyResult("pdf_not_found");
    }

    if (candidates.length > MAX_CANDIDATES) {
      return emptyResult("too_many_pdf_candidates");
    }

    const matches: Array<{
      candidate: Candidate;
      buffer: Buffer;
    }> = [];

    let incomplete = false;
    let total = 0;

    for (const candidate of candidates) {
      const buffer = await fetchPdf(candidate);

      if (!buffer) {
        incomplete = true;
        continue;
      }

      total += buffer.length;

      if (total > MAX_SCAN) {
        incomplete = true;
        break;
      }

      try {
        const first = await pdfParse(buffer, { max: 1 });

        if (issuerMatches(companyName, first.text || "")) {
          matches.push({ candidate, buffer });
        }
      } catch {
        incomplete = true;
      }
    }

    if (incomplete) {
      return {
        ...emptyResult("pdf_candidate_scan_incomplete"),
        signals: ["ALL_CANDIDATES_NOT_VERIFIED_RETRY_REQUIRED"],
      };
    }

    if (matches.length > 1) {
      return {
        ...emptyResult("multiple_issuer_matching_pdfs"),
        documentClassificationStatus: "ambiguous",
        issuerIdentityStatus: "conflict",
        validationStatus: "conflict",
        signals: ["MULTIPLE_PDFS_MATCHED_ISSUER"],
      };
    }

    if (matches.length !== 1) {
      return {
        ...emptyResult("pdf_issuer_mismatch"),
        issuerIdentityStatus: "conflict",
        validationStatus: "invalid",
        signals: ["NO_PDF_MATCHED_EXPECTED_ISSUER"],
      };
    }

    const selected = matches[0];
    const parsed = await pdfParse(selected.buffer);
    const text = (parsed.text || "").slice(0, 2_000_000);

    if (!text.trim()) {
      return emptyResult("pdf_text_empty");
    }

    const first = await pdfParse(selected.buffer, { max: 1 });

    if (!issuerMatches(companyName, first.text || "")) {
      return {
        ...emptyResult("pdf_issuer_mismatch"),
        issuerIdentityStatus: "conflict",
        validationStatus: "invalid",
        signals: ["FIRST_PAGE_ISSUER_MISMATCH"],
      };
    }

    const doc = classifyDocument(text);
    const ipo = classifyIpoType(text);

    return {
      status: "pdf_processed",
      pdfUrl: selected.candidate.url,
      pdfHash: hash(selected.buffer),
      ipoType: ipo.type,
      documentType: doc.type,
      underlyingDocumentType: doc.underlying,
      documentClassificationStatus: doc.status,
      issuerIdentityStatus: "verified",
      validationStatus:
        doc.status === "verified" ? "valid" : "unverified",
      signals: [
        "EXACT_ISSUER_PHRASE_FOUND_ON_FIRST_PAGE",
        "ONLY_ONE_PDF_MATCHED_ISSUER",
        ...doc.signals,
        ...ipo.signals,
      ],
      issuerMatch: true,
    };
  } catch (error) {
    console.error("SEBI PDF verification error:", error);
    return emptyResult("pdf_fetch_failed");
  }
}

/**
 * Re-verify a previously recorded official SEBI PDF.
 * The URL is validated again, the PDF is downloaded again,
 * and issuer/document classification are checked from its contents.
 * Database metadata is never used as proof of classification.
 */
export async function verifyKnownSebiPdf(
  pdfUrl: string,
  companyName: string
): Promise<PdfResult> {
  try {
    const url = new URL(pdfUrl);

    if (!validPdf(url)) {
      return emptyResult("invalid_known_pdf_url");
    }

    const candidate: Candidate = {
      url: url.href,
      label: "Previously recorded official SEBI PDF",
    };

    const buffer = await fetchPdf(candidate);

    if (!buffer) {
      return emptyResult("known_pdf_fetch_failed");
    }

    const first = await pdfParse(buffer, { max: 1 });
    const firstPageText = first.text || "";

    if (!issuerMatches(companyName, firstPageText)) {
      return {
        ...emptyResult("known_pdf_issuer_mismatch"),
        issuerIdentityStatus: "conflict",
        validationStatus: "invalid",
        signals: ["KNOWN_PDF_FIRST_PAGE_ISSUER_MISMATCH"],
      };
    }

    const parsed = await pdfParse(buffer);
    const text = (parsed.text || "").slice(0, 2_000_000);

    if (!text.trim()) {
      return emptyResult("known_pdf_text_empty");
    }

    // Independently parse the first page again after full-document parsing.
    const firstRecheck = await pdfParse(buffer, { max: 1 });

    if (!issuerMatches(companyName, firstRecheck.text || "")) {
      return {
        ...emptyResult("known_pdf_issuer_mismatch"),
        issuerIdentityStatus: "conflict",
        validationStatus: "invalid",
        signals: ["KNOWN_PDF_ISSUER_RECHECK_FAILED"],
      };
    }

    const doc = classifyDocument(text);
    const ipo = classifyIpoType(text);

    return {
      status: "known_pdf_reverified",
      pdfUrl: url.href,
      pdfHash: hash(buffer),
      ipoType: ipo.type,
      documentType: doc.type,
      underlyingDocumentType: doc.underlying,
      documentClassificationStatus: doc.status,
      issuerIdentityStatus: "verified",
      validationStatus:
        doc.status === "verified" ? "valid" : "unverified",
      signals: [
        "KNOWN_OFFICIAL_SEBI_PDF_REDOWNLOADED",
        "EXACT_ISSUER_PHRASE_FOUND_ON_FIRST_PAGE",
        ...doc.signals,
        ...ipo.signals,
      ],
      issuerMatch: true,
    };
  } catch (error) {
    console.error("Known SEBI PDF verification error:", error);
    return emptyResult("known_pdf_fetch_failed");
  }
}

function stageForVerifiedDocument(
  type: DocumentType,
  underlying: UnderlyingDocumentType | null
): string | null {
  if (type === "drhp") return "drhp_filed";
  if (type === "udrhp_i") return "udrhp_filed";

  if (
    type === "draft_abridged_prospectus" &&
    underlying === "udrhp_i"
  ) {
    return "udrhp_filed";
  }

  if (
    type === "draft_abridged_prospectus" &&
    underlying === "drhp"
  ) {
    return "drhp_filed";
  }

  if (type === "rhp") return "rhp_filed";

  return null;
}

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

  if (queue.source_name !== "SEBI") {
    throw new Error("SEBI verifier cannot process non-SEBI queue records.");
  }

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

  const evidenceHash = hash(
    `SEBI|${result.documentType || "ambiguous"}|${result.underlyingDocumentType || "no-underlying"}|${result.pdfUrl}|${result.pdfHash || "nohash"}`
  );

  const evidencePayload = {
    source_name: "SEBI",
    source_url: result.pdfUrl,
    evidence_type: "drhp_document",
    field_name: "document_type",
    field_value: result.documentType || "ambiguous",
    issuer_name: queue.company_name,
    is_official_source: true,
    content_hash: evidenceHash,
    observed_at: new Date().toISOString(),
    metadata: {
      listing_page: queue.source_url,
      document_url: result.pdfUrl,
      document_status: result.status,
      pdf_sha256: result.pdfHash,
      classification_engine: VERSION,
      classification_signals: result.signals,
      document_type_detected: result.documentType,
      underlying_document_type_detected:
        result.underlyingDocumentType,
      issuer_match_verified: true,
    },
  };

  const { data, error: rpcError } = await supabaseAdmin.rpc(
    "save_ipo_collection_record",
    {
      p_queue: queuePayload as never,
      p_evidence: evidencePayload as never,
    }
  );

  if (rpcError) throw new Error(rpcError.message);

  const rpc = data as {
    success?: boolean;
    queue_id?: string;
  } | null;

  if (!rpc?.success || !rpc.queue_id) {
    throw new Error("PDF evidence RPC did not return queue ID.");
  }

  const { data: evidenceRows, error } = await supabaseAdmin
    .from("ipo_source_evidence")
    .select("id, metadata")
    .eq("queue_id", rpc.queue_id)
    .eq("evidence_type", "drhp_document")
    .eq("content_hash", evidenceHash);

  if (error) throw new Error(error.message);

  let updated = 0;

  for (const row of evidenceRows || []) {
    const metadata =
      row.metadata && typeof row.metadata === "object"
        ? row.metadata as Record<string, unknown>
        : {};

    if (metadata.classification_engine !== VERSION) continue;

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
        metadata: {
          ...metadata,
          classification_checked_at: new Date().toISOString(),
        },
      })
      .eq("id", row.id)
      .eq("queue_id", rpc.queue_id)
      .eq("content_hash", evidenceHash);

    if (updateError) throw new Error(updateError.message);

    updated++;
  }

  if (
    result.documentClassificationStatus === "verified" &&
    result.issuerIdentityStatus === "verified" &&
    result.validationStatus === "valid" &&
    result.documentType
  ) {
    const stage = stageForVerifiedDocument(
      result.documentType,
      result.underlyingDocumentType
    );

    if (stage) {
      const rawPayload =
        queue.raw_payload &&
        typeof queue.raw_payload === "object" &&
        !Array.isArray(queue.raw_payload)
          ? queue.raw_payload as Record<string, unknown>
          : {};

      const filingDate =
        typeof rawPayload.filing_date === "string"
          ? rawPayload.filing_date
          : queue.drhp_filed_date;

      const { data: savedEvidence, error: evidenceReadError } =
        await supabaseAdmin
          .from("ipo_source_evidence")
          .select("id")
          .eq("queue_id", rpc.queue_id)
          .eq("content_hash", evidenceHash)
          .eq("document_classification_status", "verified")
          .eq("issuer_identity_status", "verified")
          .eq("validation_status", "valid")
          .limit(1);

      if (evidenceReadError) {
        throw new Error(evidenceReadError.message);
      }

      const evidenceIds = (savedEvidence || []).map(x => x.id);

      if (evidenceIds.length) {
        let sourceDescription =
          `SEBI ${result.documentType.toUpperCase()} PDF`;

        if (
          result.documentType === "draft_abridged_prospectus" &&
          result.underlyingDocumentType === "udrhp_i"
        ) {
          sourceDescription =
            "SEBI Draft Abridged Prospectus relating to UDRHP-I";
        } else if (
          result.documentType === "draft_abridged_prospectus" &&
          result.underlyingDocumentType === "drhp"
        ) {
          sourceDescription =
            "SEBI Draft Abridged Prospectus relating to DRHP";
        }

        const assessmentPayload = {
          evidence_ids: evidenceIds,
          effective_date: filingDate,
          source_summary:
            `${sourceDescription} verified; issuer matched.`,
          assessment_notes:
            `Verifier ${VERSION}. No automatic publication or IPO linking.`,
          assessed_at: new Date().toISOString(),
        };

        const { data: existing, error: existingError } =
          await supabaseAdmin
            .from("ipo_lifecycle_assessments")
            .select("id, assessment_status")
            .eq("queue_id", rpc.queue_id)
            .eq("lifecycle_stage", stage)
            .maybeSingle();

        if (existingError) {
          throw new Error(existingError.message);
        }

        if (existing) {
          if (existing.assessment_status === "pending") {
            const { error: updateError } = await supabaseAdmin
              .from("ipo_lifecycle_assessments")
              .update({
                ...assessmentPayload,
                assessment_status: "verified",
                identity_match_status: "matched",
              })
              .eq("id", existing.id)
              .eq("assessment_status", "pending");

            if (updateError) {
              throw new Error(updateError.message);
            }
          }
        } else {
          const { error: insertError } = await supabaseAdmin
            .from("ipo_lifecycle_assessments")
            .insert({
              queue_id: rpc.queue_id,
              lifecycle_stage: stage,
              assessment_status: "verified",
              identity_match_status: "matched",
              confidence_score: null,
              candidate_id: null,
              ...assessmentPayload,
            });

          if (insertError) {
            if (insertError.code !== "23505") {
              throw new Error(insertError.message);
            }

            const { error: retryUpdateError } = await supabaseAdmin
              .from("ipo_lifecycle_assessments")
              .update({
                ...assessmentPayload,
                assessment_status: "verified",
                identity_match_status: "matched",
              })
              .eq("queue_id", rpc.queue_id)
              .eq("lifecycle_stage", stage)
              .eq("assessment_status", "pending");

            if (retryUpdateError) {
              throw new Error(retryUpdateError.message);
            }
          }
        }
      }
    }
  }

  if (result.ipoType && queue.review_status === "pending") {
    const { error: queueUpdateError } = await supabaseAdmin
      .from("ipo_import_queue")
      .update({ ipo_type: result.ipoType })
      .eq("id", rpc.queue_id)
      .eq("review_status", "pending")
      .is("ipo_type", null);

    if (queueUpdateError) {
      throw new Error(queueUpdateError.message);
    }
  }

  return updated;
}
