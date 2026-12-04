
import "server-only";

import { createHash } from "crypto";
import pdfParse from "pdf-parse";
import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { requireApiRole } from "@/lib/require-api-role";
import { runIpoMatching } from "@/lib/run-ipo-matching";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SEBI_URL =
  "https://www.sebi.gov.in/sebiweb/home/HomeAction.do?doListing=yes&sid=3&smid=10&ssid=15";

const SEBI_HOSTS = new Set(["www.sebi.gov.in", "sebi.gov.in"]);
const MAX_PDF_SIZE = 15 * 1024 * 1024;
const MAX_PDF_LINKS = 5;
const MAX_PAGE_SIZE = 3 * 1024 * 1024;
const IPO_TYPE_TEXT_LIMIT = 30_000;
const VERIFIER_VERSION = "capital360ipo_pdf_verifier_v1";

type IpoType = "SME" | "Mainboard";

type DocumentType =
  | "drhp"
  | "udrhp_i"
  | "draft_abridged_prospectus"
  | "rhp"
  | "prospectus"
  | "addendum"
  | "other";

type UnderlyingDocumentType =
  | "drhp"
  | "udrhp_i"
  | "rhp"
  | "prospectus"
  | "other";

type AtomicSaveResult = {
  success?: boolean;
  queue_id?: string;
  queue_inserted?: boolean;
  queue_duplicate?: boolean;
  evidence_inserted?: boolean;
  evidence_duplicate?: boolean;
  evidence_status?: string;
};

type Filing = {
  companyName: string;
  title: string;
  filingDate: string;
  sourceUrl: string;
};

type DocumentClassification = {
  documentType: DocumentType | null;
  underlyingDocumentType: UnderlyingDocumentType | null;
  status: "verified" | "ambiguous" | "conflict";
  signals: string[];
};

type DocumentResult = {
  pdfUrl: string | null;
  ipoType: IpoType | null;
  status: string;
  signals: string[];
  pdfHash: string | null;
  documentType: DocumentType | null;
  underlyingDocumentType: UnderlyingDocumentType | null;
  documentClassificationStatus: "unverified" | "verified" | "ambiguous" | "conflict";
  issuerIdentityStatus: "unverified" | "verified" | "conflict";
  validationStatus: "unverified" | "valid" | "invalid" | "conflict";
  classificationSourceUrl: string | null;
  issuerMatch: boolean;
};

function jsonResponse(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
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
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function validDate(year: number, month: number, day: number): boolean {
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1) {
    return false;
  }

  const date = new Date(Date.UTC(year, month - 1, day));

  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function formatDate(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function parseDate(value: string): string | null {
  const months: Record<string, number> = {
    jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
    jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
  };

  const iso = value.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);

  if (iso) {
    const year = Number(iso[1]);
    const month = Number(iso[2]);
    const day = Number(iso[3]);

    if (validDate(year, month, day)) return formatDate(year, month, day);
  }

  const monthFirst = value.match(
    /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{1,2}),?\s+(\d{4})\b/i
  );

  if (monthFirst) {
    const month = months[monthFirst[1].slice(0, 3).toLowerCase()];
    const day = Number(monthFirst[2]);
    const year = Number(monthFirst[3]);

    if (validDate(year, month, day)) return formatDate(year, month, day);
  }

  const dayFirst = value.match(
    /\b(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{4})\b/i
  );

  if (dayFirst) {
    const day = Number(dayFirst[1]);
    const month = months[dayFirst[2].slice(0, 3).toLowerCase()];
    const year = Number(dayFirst[3]);

    if (validDate(year, month, day)) return formatDate(year, month, day);
  }

  return null;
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

function isValidFilingRow(rowText: string, title: string): boolean {
  const combined = `${rowText} ${title}`;

  if (/\b(?:addendum|corrigendum)\b/i.test(combined)) return false;

  return (
    /\b(?:U?DRHP)\b/i.test(combined) ||
    /\bDraft\s+Abridged\s+Prospectus\b/i.test(combined) ||
    /\bDraft\s+Red\s+Herring\s+Prospectus\b/i.test(combined)
  );
}

function isValidSebiUrl(url: URL): boolean {
  return (
    url.protocol === "https:" &&
    SEBI_HOSTS.has(url.hostname) &&
    !url.username &&
    !url.password &&
    !url.port &&
    url.pathname.startsWith("/filings/public-issues/")
  );
}

function isValidSebiPdfUrl(url: URL): boolean {
  const pathname = url.pathname.toLowerCase();

  const allowedPath =
    pathname.startsWith("/sebi_data/attachdocs/") ||
    pathname.startsWith("/sebi_data/commondocs/") ||
    pathname.startsWith("/filings/public-issues/");

  return (
    url.protocol === "https:" &&
    SEBI_HOSTS.has(url.hostname) &&
    !url.username &&
    !url.password &&
    !url.port &&
    pathname.endsWith(".pdf") &&
    allowedPath
  );
}

function extractPdfLinks(html: string, baseUrl: string): string[] {
  const links = [
    ...html.matchAll(
      /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi
    ),
  ];

  const results = new Set<string>();

  for (const link of links) {
    try {
      const rawHref = link[1].replace(/&amp;/gi, "&").trim();
      const url = new URL(rawHref, baseUrl);

      if (!isValidSebiPdfUrl(url)) continue;

      results.add(url.href);
      if (results.size >= MAX_PDF_LINKS) break;
    } catch {
      continue;
    }
  }

  return [...results];
}

function normalizeIssuerTokens(value: string): string[] {
  const ignored = new Set([
    "limited", "ltd", "private", "pvt", "company", "co",
    "incorporated", "inc", "corporation", "corp",
  ]);

  return [
    ...new Set(
      value
        .toLowerCase()
        .replace(/&/g, " and ")
        .replace(/[^a-z0-9]+/g, " ")
        .split(/\s+/)
        .filter((token) => token.length > 1 && !ignored.has(token))
    ),
  ];
}

function isPdfIssuerMatch(companyName: string, pdfText: string): boolean {
  const companyTokens = normalizeIssuerTokens(companyName);

  if (companyTokens.length < 2) return false;

  const issuerPhrase = companyTokens.join(" ");
  const openingText = pdfText.slice(0, 30_000);

  const normalizedOpeningText = ` ${openingText
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()} `;

  return normalizedOpeningText.includes(` ${issuerPhrase} `);
}

/**
 * Detects document type from PDF text, not from its filename.
 * Conflicting or missing title signals are not automatically verified.
 */
function classifyDocumentType(pdfText: string): DocumentClassification {
  const text = pdfText
    .slice(0, 30_000)
    .replace(/\s+/g, " ")
    .toUpperCase();

  const signals: string[] = [];

  const hasAddendum = /\bADDENDUM\b/.test(text);

  if (hasAddendum) {
    const underlyingSignals: UnderlyingDocumentType[] = [];

    if (/ADDENDUM.{0,250}\bUPDATED\s+DRAFT\s+RED\s+HERRING\s+PROSPECTUS\b/.test(text)) {
      underlyingSignals.push("udrhp_i");
    }

    if (/ADDENDUM.{0,250}\bDRAFT\s+RED\s+HERRING\s+PROSPECTUS\b/.test(text)) {
      underlyingSignals.push("drhp");
    }

    if (/ADDENDUM.{0,250}\bRED\s+HERRING\s+PROSPECTUS\b/.test(text)) {
      underlyingSignals.push("rhp");
    }

    if (/ADDENDUM.{0,250}\bPROSPECTUS\b/.test(text)) {
      underlyingSignals.push("prospectus");
    }

    const uniqueUnderlying = [...new Set(underlyingSignals)];

    if (uniqueUnderlying.length > 1) {
      return {
        documentType: "addendum",
        underlyingDocumentType: null,
        status: "ambiguous",
        signals: ["ADDENDUM_FOUND", "MULTIPLE_UNDERLYING_TYPES"],
      };
    }

    return {
      documentType: "addendum",
      underlyingDocumentType: uniqueUnderlying[0] || null,
      status: "verified",
      signals: [
        "ADDENDUM_HEADING_FOUND",
        ...(uniqueUnderlying.length ? [`UNDERLYING_${uniqueUnderlying[0].toUpperCase()}`] : []),
      ],
    };
  }

  const detected: DocumentType[] = [];

  if (
    /\bUPDATED\s+DRAFT\s+RED\s+HERRING\s+PROSPECTUS\b/.test(text) ||
    /\bUDRHP\s*[-–]?\s*I\b/.test(text)
  ) {
    detected.push("udrhp_i");
    signals.push("UDRHP_I_HEADING_FOUND");
  }

  if (
    /\bDRAFT\s+ABRIDGED\s+PROSPECTUS\b/.test(text) ||
    /\bDRAFT\s+ABRIDGED\s+PROSPECTUS\b/.test(text.slice(0, 12_000))
  ) {
    detected.push("draft_abridged_prospectus");
    signals.push("DRAFT_ABRIDGED_PROSPECTUS_HEADING_FOUND");
  }

  if (
    /\bDRAFT\s+RED\s+HERRING\s+PROSPECTUS\b/.test(text) &&
    !/\bUPDATED\s+DRAFT\s+RED\s+HERRING\s+PROSPECTUS\b/.test(text)
  ) {
    detected.push("drhp");
    signals.push("DRHP_HEADING_FOUND");
  }

  if (
    /\bRED\s+HERRING\s+PROSPECTUS\b/.test(text) &&
    !/\bDRAFT\s+RED\s+HERRING\s+PROSPECTUS\b/.test(text) &&
    !/\bUPDATED\s+DRAFT\s+RED\s+HERRING\s+PROSPECTUS\b/.test(text)
  ) {
    detected.push("rhp");
    signals.push("RHP_HEADING_FOUND");
  }

  if (
    /\bPROSPECTUS\b/.test(text) &&
    !/\b(?:DRAFT\s+RED\s+HERRING|UPDATED\s+DRAFT\s+RED\s+HERRING|RED\s+HERRING|DRAFT\s+ABRIDGED)\s+PROSPECTUS\b/.test(text)
  ) {
    detected.push("prospectus");
    signals.push("PROSPECTUS_HEADING_FOUND");
  }

  const uniqueTypes = [...new Set(detected)];

  if (uniqueTypes.length > 1) {
    return {
      documentType: null,
      underlyingDocumentType: null,
      status: "ambiguous",
      signals: [...signals, "MULTIPLE_DOCUMENT_TYPE_SIGNALS"],
    };
  }

  if (uniqueTypes.length === 1) {
    return {
      documentType: uniqueTypes[0],
      underlyingDocumentType:
        uniqueTypes[0] === "drhp" ||
        uniqueTypes[0] === "udrhp_i" ||
        uniqueTypes[0] === "rhp" ||
        uniqueTypes[0] === "prospectus"
          ? uniqueTypes[0]
          : null,
      status: "verified",
      signals,
    };
  }

  return {
    documentType: null,
    underlyingDocumentType: null,
    status: "ambiguous",
    signals: ["NO_EXPLICIT_DOCUMENT_TYPE_HEADING"],
  };
}

/**
 * Conservative Mainboard/SME classification.
 */
function classifyIpoType(text: string): {
  ipoType: IpoType | null;
  signals: string[];
} {
  const normalized = text
    .slice(0, IPO_TYPE_TEXT_LIMIT)
    .replace(/\s+/g, " ")
    .toUpperCase();

  const listingAction =
    String.raw`(?:PROPOSED\s+TO\s+BE\s+LISTED|PROPOSED\s+LISTING|TO\s+BE\s+LISTED|WILL\s+BE\s+LISTED|ARE\s+TO\s+BE\s+LISTED)`;

  const exchange =
    String.raw`(?:BSE(?:\s+LIMITED)?|BOMBAY\s+STOCK\s+EXCHANGE(?:\s+LIMITED)?|NSE(?:\s+LIMITED)?|NATIONAL\s+STOCK\s+EXCHANGE(?:\s+OF\s+INDIA)?(?:\s+LIMITED)?)`;

  const smePlatform =
    String.raw`(?:SME\s+PLATFORM|SME\s+EXCHANGE|SME\s+SEGMENT|BSE\s+SME|NSE\s+EMERGE|EMERGE\s+PLATFORM)`;

  const mainboardPlatform = String.raw`(?:MAIN\s+BOARD|MAINBOARD)`;

  const smePatterns = [
    new RegExp(String.raw`\b${listingAction}\b.{0,180}\b${smePlatform}\b.{0,120}\b${exchange}\b`, "g"),
    new RegExp(String.raw`\b${listingAction}\b.{0,180}\b${exchange}\b.{0,120}\b${smePlatform}\b`, "g"),
    new RegExp(String.raw`\b${listingAction}\b.{0,180}\b(?:BSE\s+SME|NSE\s+EMERGE)\b`, "g"),
    new RegExp(String.raw`\b${exchange}\b.{0,120}\b${smePlatform}\b.{0,180}\b${listingAction}\b`, "g"),
  ];

  const mainboardPatterns = [
    new RegExp(String.raw`\b${listingAction}\b.{0,180}\b${mainboardPlatform}\b.{0,120}\b${exchange}\b`, "g"),
    new RegExp(String.raw`\b${listingAction}\b.{0,180}\b${exchange}\b.{0,120}\b${mainboardPlatform}\b`, "g"),
    new RegExp(String.raw`\b${exchange}\b.{0,120}\b${mainboardPlatform}\b.{0,180}\b${listingAction}\b`, "g"),
  ];

  const smeSignals: string[] = [];
  const mainboardSignals: string[] = [];

  for (const pattern of smePatterns) {
    const matches = normalized.match(pattern);
    if (matches) smeSignals.push(...matches);
  }

  for (const pattern of mainboardPatterns) {
    const matches = normalized.match(pattern);
    if (matches) mainboardSignals.push(...matches);
  }

  if (smeSignals.length && mainboardSignals.length) {
    return {
      ipoType: null,
      signals: [...new Set([...smeSignals, ...mainboardSignals])],
    };
  }

  if (smeSignals.length) {
    return { ipoType: "SME", signals: [...new Set(smeSignals)] };
  }

  if (mainboardSignals.length) {
    return { ipoType: "Mainboard", signals: [...new Set(mainboardSignals)] };
  }

  return { ipoType: null, signals: [] };
}

function emptyDocumentResult(status = "document_not_found"): DocumentResult {
  return {
    pdfUrl: null,
    ipoType: null,
    status,
    signals: [],
    pdfHash: null,
    documentType: null,
    underlyingDocumentType: null,
    documentClassificationStatus: "unverified",
    issuerIdentityStatus: "unverified",
    validationStatus: "unverified",
    classificationSourceUrl: null,
    issuerMatch: false,
  };
}

async function fetchDocumentClassification(
  filingUrl: string,
  companyName: string
): Promise<DocumentResult> {
  try {
    const pageResponse = await fetch(filingUrl, {
      method: "GET",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; Capital360IPO/1.0)",
        Accept: "text/html,application/xhtml+xml",
        Referer: "https://www.sebi.gov.in/",
      },
    });

    if (!pageResponse.ok) {
      return emptyDocumentResult(`detail_page_http_${pageResponse.status}`);
    }

    const pageSize = Number(pageResponse.headers.get("content-length") || 0);

    if (pageSize > MAX_PAGE_SIZE) {
      return emptyDocumentResult("detail_page_too_large");
    }

    const html = await pageResponse.text();

    if (!html || html.length > MAX_PAGE_SIZE) {
      return emptyDocumentResult("invalid_detail_page");
    }

    const pdfLinks = extractPdfLinks(html, filingUrl);

    if (!pdfLinks.length) return emptyDocumentResult();

    const detectedTypes: IpoType[] = [];
    const allSignals: string[] = [];

    let selected: DocumentResult | null = null;
    let selectedScore = -1;
    let downloadFailures = 0;
    let parseFailures = 0;
    let issuerMismatches = 0;
    let matchingIssuerPdfs = 0;

    for (const pdfUrl of pdfLinks) {
      try {
        const pdfResponse = await fetch(pdfUrl, {
          method: "GET",
          cache: "no-store",
          redirect: "error",
          signal: AbortSignal.timeout(20000),
          headers: {
            "User-Agent": "Mozilla/5.0 (compatible; Capital360IPO/1.0)",
            Accept: "application/pdf,application/octet-stream",
            Referer: "https://www.sebi.gov.in/",
          },
        });

        if (!pdfResponse.ok) {
          downloadFailures++;
          continue;
        }

        const contentLength = Number(
          pdfResponse.headers.get("content-length") || 0
        );

        if (contentLength > MAX_PDF_SIZE) {
          downloadFailures++;
          continue;
        }

        const buffer = Buffer.from(await pdfResponse.arrayBuffer());

        if (
          buffer.length < 8 ||
          buffer.length > MAX_PDF_SIZE ||
          buffer.subarray(0, 5).toString("ascii") !== "%PDF-"
        ) {
          downloadFailures++;
          continue;
        }

        let parsed;

        try {
          parsed = await pdfParse(buffer);
        } catch (error) {
          parseFailures++;
          console.error(
            "SEBI PDF parsing failed:",
            error instanceof Error ? error.message : "Unknown PDF error"
          );
          continue;
        }

        const pdfText = parsed.text.slice(0, 2_000_000);

        if (!pdfText.trim()) {
          parseFailures++;
          continue;
        }

        if (!isPdfIssuerMatch(companyName, pdfText)) {
          issuerMismatches++;
          continue;
        }

        matchingIssuerPdfs++;

        const docClass = classifyDocumentType(pdfText);
        const ipoClass = classifyIpoType(pdfText);

        const candidate: DocumentResult = {
          pdfUrl,
          ipoType: ipoClass.ipoType,
          status: ipoClass.ipoType ? "type_detected" : "pdf_found_type_not_explicit",
          signals: [...new Set([...docClass.signals, ...ipoClass.signals])],
          pdfHash: sha256(buffer),
          documentType: docClass.documentType,
          underlyingDocumentType: docClass.underlyingDocumentType,
          documentClassificationStatus: docClass.status,
          issuerIdentityStatus: "verified",
          validationStatus:
            docClass.status === "verified" ? "valid" : "unverified",
          classificationSourceUrl: pdfUrl,
          issuerMatch: true,
        };

        const score =
          (docClass.status === "verified" ? 2 : 0) +
          (ipoClass.ipoType ? 1 : 0);

        if (!selected || score > selectedScore) {
          selected = candidate;
          selectedScore = score;
        }

        if (ipoClass.ipoType) detectedTypes.push(ipoClass.ipoType);
        allSignals.push(...docClass.signals, ...ipoClass.signals);
      } catch (error) {
        downloadFailures++;
        console.error(
          "SEBI PDF download failed:",
          error instanceof Error ? error.message : "Unknown download error"
        );
      }
    }

    if (!selected) {
      if (issuerMismatches) {
        return {
          ...emptyDocumentResult("pdf_issuer_mismatch"),
          issuerIdentityStatus: "conflict",
          validationStatus: "invalid",
        };
      }

      if (parseFailures) return emptyDocumentResult("pdf_parse_failed");
      if (downloadFailures) return emptyDocumentResult("pdf_download_failed");

      return emptyDocumentResult("pdf_processing_failed");
    }

    const uniqueIpoTypes = [...new Set(detectedTypes)];

    if (uniqueIpoTypes.length > 1) {
      selected.ipoType = null;
      selected.status = "conflicting_ipo_type_signals";
      selected.validationStatus = "conflict";
      selected.signals = [...new Set([...selected.signals, ...allSignals])];
    }

    if (matchingIssuerPdfs > 0 && selected.documentClassificationStatus === "conflict") {
      selected.validationStatus = "conflict";
    }

    return selected;
  } catch (error) {
    console.error(
      "SEBI document fetch failed:",
      error instanceof Error ? error.message : "Unknown document error"
    );

    return emptyDocumentResult("document_fetch_failed");
  }
}

async function saveCollectionRecord(
  queuePayload: object,
  evidencePayload: object
): Promise<AtomicSaveResult> {
  const { data, error } = await supabaseAdmin.rpc(
    "save_ipo_collection_record",
    {
      p_queue: queuePayload as never,
      p_evidence: evidencePayload as never,
    }
  );

  if (error) {
    throw new Error(`SEBI atomic collection failed: ${error.message}`);
  }

  const result = data as AtomicSaveResult | null;

  if (!result || result.success !== true || !result.queue_id) {
    throw new Error("SEBI atomic RPC returned an invalid result.");
  }

  return result;
}

/**
 * Updates existing PDF evidence rows as well as newly inserted rows.
 * Manual classifications are preserved.
 */
async function persistPdfClassification(
  queueId: string,
  document: DocumentResult
): Promise<number> {
  if (!document.pdfUrl || !document.issuerMatch) return 0;

  const { data: rows, error } = await supabaseAdmin
    .from("ipo_source_evidence")
    .select(
      "id, source_url, evidence_type, metadata, validation_status, document_classification_status, issuer_identity_status"
    )
    .eq("queue_id", queueId)
    .in("evidence_type", ["drhp_document", "drhp_document_ipo_type"]);

  if (error) {
    throw new Error(`Unable to load existing PDF evidence: ${error.message}`);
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

    if (storedUrl !== document.pdfUrl) continue;

    const isOurPreviousResult =
      metadata.classification_engine === VERIFIER_VERSION;

    const isStillUnverified =
      row.validation_status === "unverified" &&
      row.document_classification_status === "unverified" &&
      row.issuer_identity_status === "unverified";

    // Never overwrite a manual or unrelated verification decision.
    if (!isOurPreviousResult && !isStillUnverified) continue;

    const updatedMetadata = {
      ...metadata,
      classification_engine: VERIFIER_VERSION,
      classification_checked_at: new Date().toISOString(),
      document_status: document.status,
      detected_ipo_type: document.ipoType,
      classification_signals: document.signals,
      pdf_sha256: document.pdfHash,
      issuer_match_verified: document.issuerMatch,
      document_type_detected: document.documentType,
      underlying_document_type_detected: document.underlyingDocumentType,
      document_classification_status: document.documentClassificationStatus,
      issuer_identity_status: document.issuerIdentityStatus,
      validation_status: document.validationStatus,
      classification_source_url: document.classificationSourceUrl,
    };

    const { error: updateError } = await supabaseAdmin
      .from("ipo_source_evidence")
      .update({
        document_type: document.documentType,
        underlying_document_type: document.underlyingDocumentType,
        document_classification_status:
          document.documentClassificationStatus,
        issuer_identity_status: document.issuerIdentityStatus,
        detected_ipo_type: document.ipoType,
        validation_status: document.validationStatus,
        classification_source_url: document.classificationSourceUrl,
        metadata: updatedMetadata,
      })
      .eq("id", row.id);

    if (updateError) {
      throw new Error(
        `PDF evidence classification update failed: ${updateError.message}`
      );
    }

    updated++;
  }

  return updated;
}

async function writeLog(
  taskName: string,
  status: "success" | "failed",
  message: string
) {
  const { error } = await supabaseAdmin
    .from("automation_logs")
    .insert({
      task_name: taskName,
      status,
      message: message.slice(0, 500),
    });

  if (error) {
    console.error(`Automation log failed (${taskName}):`, error.message);
  }
}

async function collectIpos() {
  try {
    const response = await fetch(SEBI_URL, {
      method: "GET",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(20000),
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; Capital360IPO/1.0)",
        Accept: "text/html,application/xhtml+xml",
        Referer: "https://www.sebi.gov.in/",
      },
    });

    if (!response.ok) {
      throw new Error(`SEBI returned HTTP ${response.status}`);
    }

    const html = await response.text();

    if (!html || html.length < 500) {
      throw new Error("SEBI returned an empty or incomplete page.");
    }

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

        if (!isValidFilingRow(rowText, title)) continue;

        let sourceUrl: URL;

        try {
          sourceUrl = new URL(
            link[1].replace(/&amp;/gi, "&"),
            SEBI_URL
          );
        } catch {
          continue;
        }

        if (!isValidSebiUrl(sourceUrl)) continue;

        const companyName = extractCompanyName(title);

        if (!companyName || companyName.length < 3) continue;

        filings.set(sourceUrl.href, {
          companyName,
          title,
          filingDate,
          sourceUrl: sourceUrl.href,
        });
      }
    }

    if (!filings.size) {
      throw new Error(
        `No DRHP records parsed. HTML length: ${html.length}; rows found: ${rows.length}.`
      );
    }

    let detected = 0;
    let inserted = 0;
    let duplicates = 0;
    let evidenceInserted = 0;
    let evidenceDuplicates = 0;
    let documentFound = 0;
    let typeDetected = 0;
    let typeMissing = 0;
    let typeUpdated = 0;
    let classificationUpdated = 0;
    let documentErrors = 0;

    const documentStatusCounts: Record<string, number> = {};
    const classificationCounts: Record<string, number> = {};

    for (const filing of filings.values()) {
      detected++;

      const document = await fetchDocumentClassification(
        filing.sourceUrl,
        filing.companyName
      );

      documentStatusCounts[document.status] =
        (documentStatusCounts[document.status] || 0) + 1;

      classificationCounts[document.documentClassificationStatus] =
        (classificationCounts[document.documentClassificationStatus] || 0) + 1;

      if (document.pdfUrl) documentFound++;
      if (document.ipoType) typeDetected++;
      else typeMissing++;

      if (
        document.status !== "type_detected" &&
        document.status !== "pdf_found_type_not_explicit" &&
        document.status !== "conflicting_ipo_type_signals"
      ) {
        documentErrors++;
      }

      const queueHash = sha256(`SEBI|${filing.sourceUrl}`);

      const evidenceHash = sha256(
        [
          "SEBI",
          "DRHP_FILING_LISTING",
          filing.sourceUrl,
          filing.filingDate,
          filing.title,
        ].join("|")
      );

      const collectedAt = new Date().toISOString();

      const queuePayload = {
        source_name: "SEBI",
        source_url: filing.sourceUrl,
        external_id: filing.sourceUrl,
        company_name: filing.companyName,
        ipo_type: document.ipoType,
        drhp_filed_date: filing.filingDate,
        detected_status: "drhp_filed",
        raw_payload: {
          title: filing.title,
          filing_date: filing.filingDate,
          source_url: filing.sourceUrl,
          source: "SEBI",
          document_url: document.pdfUrl,
          document_status: document.status,
          detected_ipo_type: document.ipoType,
        },
        content_hash: queueHash,
        review_status: "pending",
        collected_at: collectedAt,
      };

      const listingEvidence = {
        source_name: "SEBI",
        source_url: filing.sourceUrl,
        evidence_type: "drhp_filing_listing",
        field_name: "drhp_filed_date",
        field_value: filing.filingDate,
        issuer_name: filing.companyName,
        is_official_source: true,
        content_hash: evidenceHash,
        observed_at: collectedAt,
        metadata: {
          title: filing.title,
          listing_page: SEBI_URL,
          evidence_scope:
            "SEBI listing entry detected; document contents are separate evidence.",
        },
      };

      const result = await saveCollectionRecord(
        queuePayload,
        listingEvidence
      );

      if (result.queue_inserted === true) inserted++;
      else duplicates++;

      if (result.evidence_inserted === true) evidenceInserted++;
      else evidenceDuplicates++;

      if (document.pdfUrl) {
        const hasDetectedType = document.ipoType !== null;

        const documentEvidence = {
          source_name: "SEBI",
          source_url: document.pdfUrl,
          evidence_type: hasDetectedType
            ? "drhp_document_ipo_type"
            : "drhp_document",
          field_name: hasDetectedType ? "ipo_type" : "document_url",
          field_value: hasDetectedType
            ? document.ipoType
            : document.pdfUrl,
          issuer_name: filing.companyName,
          is_official_source: true,
          // Stable hash: a changed classification does not create a new
          // evidence identity for the same downloaded PDF.
          content_hash: sha256(
            ["SEBI", "PDF_DOCUMENT", document.pdfUrl, document.pdfHash || "unknown"].join("|")
          ),
          observed_at: collectedAt,
          metadata: {
            listing_page: filing.sourceUrl,
            document_url: document.pdfUrl,
            document_status: document.status,
            detected_ipo_type: document.ipoType,
            classification_signals: document.signals,
            pdf_sha256: document.pdfHash,
            issuer_match_verified: document.issuerMatch,
            classification_engine: VERIFIER_VERSION,
            document_type_detected: document.documentType,
            underlying_document_type_detected:
              document.underlyingDocumentType,
          },
        };

        const documentSave = await saveCollectionRecord(
          queuePayload,
          documentEvidence
        );

        if (documentSave.evidence_inserted === true) evidenceInserted++;
        else evidenceDuplicates++;

        const updatedCount = await persistPdfClassification(
          result.queue_id!,
          document
        );

        classificationUpdated += updatedCount;

        if (document.ipoType) {
          const { data: updatedRows, error: updateError } =
            await supabaseAdmin
              .from("ipo_import_queue")
              .update({ ipo_type: document.ipoType })
              .eq("id", result.queue_id)
              .eq("review_status", "pending")
              .is("ipo_type", null)
              .select("id");

          if (updateError) {
            console.error(
              "Pending IPO type update failed:",
              updateError.message
            );
          } else if (updatedRows && updatedRows.length) {
            typeUpdated++;
          }
        }
      }
    }

    // Candidate linking and automatic publication remain disabled.
    const automaticLinking = {
      success: false,
      skipped: true,
      candidateLinking: null,
      evidenceLinking: null,
      error:
        "Automatic linking is disabled pending issue-identity safety review.",
    };

    const collectionMessage =
      `Detected: ${detected}, Inserted: ${inserted}, ` +
      `Duplicates: ${duplicates}, Evidence inserted: ${evidenceInserted}, ` +
      `Evidence duplicates: ${evidenceDuplicates}, PDF found: ${documentFound}, ` +
      `IPO types detected: ${typeDetected}, IPO types missing: ${typeMissing}, ` +
      `Pending types updated: ${typeUpdated}, ` +
      `PDF classifications updated: ${classificationUpdated}`;

    let matchingResult: unknown = null;
    let matchingError: string | null = null;

    try {
      matchingResult = await runIpoMatching();
    } catch (error) {
      matchingError =
        error instanceof Error ? error.message : "Unknown matching error";

      console.error("IPO matching dry run failed:", matchingError);

      await writeLog(
        "SEBI IPO Matching Dry Run",
        "failed",
        matchingError
      );
    }

    await writeLog(
      "SEBI IPO DRHP Collection",
      "success",
      collectionMessage
    );

    return jsonResponse({
      success: true,
      status: matchingError ? "partial_success" : "success",
      collection: {
        success: true,
        detected,
        inserted,
        duplicates,
        evidenceInserted,
        evidenceDuplicates,
        documentFound,
        typeDetected,
        typeMissing,
        typeUpdated,
        classificationUpdated,
        documentErrors,
        documentStatusCounts,
        classificationCounts,
        message: collectionMessage,
      },
      automaticLinking,
      matching: {
        success: !matchingError,
        status: matchingError ? "failed" : "completed",
        mode: "dry_run",
        result: matchingResult,
        error: matchingError,
      },
      review_status: "pending",
      evidence_status: "classification_based",
      automatic_verification: true,
      automatic_publication: false,
      verifier_version: VERIFIER_VERSION,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Unknown collection error";

    console.error("IPO collection failed:", message);

    await writeLog(
      "SEBI IPO DRHP Collection",
      "failed",
      message
    );

    return jsonResponse(
      {
        success: false,
        status: "failed",
        error: "IPO collection failed. Check server logs.",
      },
      502
    );
  }
}

export async function POST(request: NextRequest) {
  const origin = request.headers.get("origin");

  if (!origin || origin !== request.nextUrl.origin) {
    return jsonResponse(
      { success: false, error: "Invalid request origin." },
      403
    );
  }

  try {
    const auth = await requireApiRole(["owner", "admin"]);

    if (!auth.authorized) return auth.response;

    return await collectIpos();
  } catch (error) {
    console.error("Manual IPO collection authorization failed:", error);

    return jsonResponse(
      {
        success: false,
        error: "Unable to authorize collection request.",
      },
      500
    );
  }
}

export async function GET(request: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;

  if (
    !cronSecret ||
    request.headers.get("authorization") !== `Bearer ${cronSecret}`
  ) {
    return jsonResponse(
      { success: false, error: "Unauthorized cron request." },
      401
    );
  }

  return collectIpos();
}
