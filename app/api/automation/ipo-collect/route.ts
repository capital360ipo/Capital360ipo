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

type IpoType = "SME" | "Mainboard";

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

type DocumentResult = {
  pdfUrl: string | null;
  ipoType: IpoType | null;
  status: string;
  signals: string[];
  pdfHash: string | null;
};

type AutomaticLinkingResult = {
  success: boolean;
  candidateLinking: unknown;
  evidenceLinking: unknown;
  error: string | null;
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
  if (
    year < 1900 ||
    year > 2100 ||
    month < 1 ||
    month > 12 ||
    day < 1
  ) {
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
    jan: 1,
    feb: 2,
    mar: 3,
    apr: 4,
    may: 5,
    jun: 6,
    jul: 7,
    aug: 8,
    sep: 9,
    oct: 10,
    nov: 11,
    dec: 12,
  };

  const iso = value.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);

  if (iso) {
    const year = Number(iso[1]);
    const month = Number(iso[2]);
    const day = Number(iso[3]);

    if (validDate(year, month, day)) {
      return formatDate(year, month, day);
    }
  }

  const monthFirst = value.match(
    /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{1,2}),?\s+(\d{4})\b/i
  );

  if (monthFirst) {
    const month = months[monthFirst[1].slice(0, 3).toLowerCase()];
    const day = Number(monthFirst[2]);
    const year = Number(monthFirst[3]);

    if (validDate(year, month, day)) {
      return formatDate(year, month, day);
    }
  }

  const dayFirst = value.match(
    /\b(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{4})\b/i
  );

  if (dayFirst) {
    const day = Number(dayFirst[1]);
    const month = months[dayFirst[2].slice(0, 3).toLowerCase()];
    const year = Number(dayFirst[3]);

    if (validDate(year, month, day)) {
      return formatDate(year, month, day);
    }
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
    .replace(
      /\s*[-–—:]\s*(?:addendum|corrigendum).*$/i,
      ""
    )
    .trim();
}

/**
 * SEBI listing rows may use "Draft Abridged Prospectus"
 * as the anchor title while DRHP/UDRHP appears elsewhere
 * in the same row.
 */
function isValidFilingRow(rowText: string, title: string): boolean {
  const combined = `${rowText} ${title}`;

  if (/\b(?:addendum|corrigendum)\b/i.test(combined)) {
    return false;
  }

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

/**
 * Removes common legal suffixes and normalizes issuer words.
 *
 * Example:
 * "South Eastern Coalfields Limited"
 * becomes:
 * ["south", "eastern", "coalfields"]
 */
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

/**
 * Strict issuer matching.
 *
 * A PDF is accepted only when:
 * 1. At least two distinctive issuer tokens exist.
 * 2. The complete normalized issuer phrase appears.
 * 3. The words appear in the same order.
 * 4. The phrase appears in the opening 30,000 characters.
 *
 * PDF filename is never treated as issuer proof.
 */
function isPdfIssuerMatch(
  companyName: string,
  pdfText: string
): boolean {
  const companyTokens = normalizeIssuerTokens(companyName);

  if (companyTokens.length < 2) {
    return false;
  }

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

function classifyIpoType(text: string): {
  ipoType: IpoType | null;
  signals: string[];
} {
  const normalized = text.replace(/\s+/g, " ").toUpperCase();

  const smePatterns = [
    /\bNSE\s*EMERGE\b/g,
    /\bBSE\s*SME\b/g,
    /\bSME\s+(?:PLATFORM|EXCHANGE|SEGMENT)\b/g,
    /\b(?:PLATFORM|EXCHANGE|SEGMENT)\s+(?:OF|FOR)\s+(?:THE\s+)?SME\b/g,
  ];

  const mainboardPatterns = [
    /\bMAIN\s*BOARD\s+(?:OF\s+)?(?:THE\s+)?(?:NATIONAL\s+STOCK\s+EXCHANGE|NSE|BSE)\b/g,
    /\b(?:NATIONAL\s+STOCK\s+EXCHANGE|NSE|BSE)\b.{0,100}\bMAIN\s*BOARD\b/g,
    /\bMAIN\s+BOARD\s+SEGMENT\b/g,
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

  if (smeSignals.length > 0 && mainboardSignals.length > 0) {
    return {
      ipoType: null,
      signals: [...smeSignals, ...mainboardSignals],
    };
  }

  if (smeSignals.length > 0) {
    return {
      ipoType: "SME",
      signals: [...new Set(smeSignals)],
    };
  }

  if (mainboardSignals.length > 0) {
    return {
      ipoType: "Mainboard",
      signals: [...new Set(mainboardSignals)],
    };
  }

  return {
    ipoType: null,
    signals: [],
  };
}

async function fetchDocumentClassification(
  filingUrl: string,
  companyName: string
): Promise<DocumentResult> {
  const emptyResult: DocumentResult = {
    pdfUrl: null,
    ipoType: null,
    status: "document_not_found",
    signals: [],
    pdfHash: null,
  };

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
      return {
        ...emptyResult,
        status: `detail_page_http_${pageResponse.status}`,
      };
    }

    const pageSize = Number(
      pageResponse.headers.get("content-length") || 0
    );

    if (pageSize > MAX_PAGE_SIZE) {
      return { ...emptyResult, status: "detail_page_too_large" };
    }

    const html = await pageResponse.text();

    if (!html || html.length > MAX_PAGE_SIZE) {
      return { ...emptyResult, status: "invalid_detail_page" };
    }

    const pdfLinks = extractPdfLinks(html, filingUrl);

    if (pdfLinks.length === 0) {
      return emptyResult;
    }

    const detectedTypes: IpoType[] = [];
    const allSignals: string[] = [];

    let selectedPdfUrl: string | null = null;
    let selectedPdfHash: string | null = null;

    let downloadAttempts = 0;
    let downloadFailures = 0;
    let parseFailures = 0;
    let issuerMismatches = 0;
    let matchingIssuerPdfs = 0;

    for (const pdfUrl of pdfLinks) {
      downloadAttempts++;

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

        // Never classify a PDF until its issuer matches strictly.
        if (!isPdfIssuerMatch(companyName, pdfText)) {
          issuerMismatches++;
          continue;
        }

        matchingIssuerPdfs++;

        const classification = classifyIpoType(pdfText);

        // Select only a PDF whose issuer has passed strict matching.
        // Prefer a PDF with an explicit IPO type signal.
        if (!selectedPdfUrl || classification.ipoType) {
          selectedPdfUrl = pdfUrl;
          selectedPdfHash = sha256(buffer);
        }

        if (classification.ipoType) {
          detectedTypes.push(classification.ipoType);
          allSignals.push(...classification.signals);
        }
      } catch (error) {
        downloadFailures++;

        console.error(
          "SEBI PDF download failed:",
          error instanceof Error ? error.message : "Unknown download error"
        );
      }
    }

    const uniqueTypes = [...new Set(detectedTypes)];

    if (uniqueTypes.length > 1) {
      return {
        pdfUrl: selectedPdfUrl,
        ipoType: null,
        status: "conflicting_document_signals",
        signals: [...new Set(allSignals)],
        pdfHash: selectedPdfHash,
      };
    }

    if (uniqueTypes.length === 1 && selectedPdfUrl) {
      return {
        pdfUrl: selectedPdfUrl,
        ipoType: uniqueTypes[0],
        status: "type_detected",
        signals: [...new Set(allSignals)],
        pdfHash: selectedPdfHash,
      };
    }

    if (matchingIssuerPdfs > 0 && selectedPdfUrl) {
      return {
        pdfUrl: selectedPdfUrl,
        ipoType: null,
        status: "pdf_found_type_not_explicit",
        signals: [],
        pdfHash: selectedPdfHash,
      };
    }

    if (issuerMismatches > 0) {
      return {
        ...emptyResult,
        status: "pdf_issuer_mismatch",
      };
    }

    if (parseFailures > 0) {
      return {
        ...emptyResult,
        status: "pdf_parse_failed",
      };
    }

    if (downloadFailures > 0) {
      return {
        ...emptyResult,
        status: "pdf_download_failed",
      };
    }

    return {
      ...emptyResult,
      status: `pdf_processing_failed_${downloadAttempts}`,
    };
  } catch (error) {
    console.error(
      "SEBI document fetch failed:",
      error instanceof Error ? error.message : "Unknown document error"
    );

    return {
      ...emptyResult,
      status: "document_fetch_failed",
    };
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
    console.error(
      `Automation log failed (${taskName}):`,
      error.message
    );
  }
}

async function runAutomaticLinking(): Promise<AutomaticLinkingResult> {
  const result: AutomaticLinkingResult = {
    success: false,
    candidateLinking: null,
    evidenceLinking: null,
    error: null,
  };

  try {
    const candidateResult = await supabaseAdmin.rpc(
      "link_ipo_queue_candidates"
    );

    if (candidateResult.error) {
      throw new Error(
        `Candidate linking failed: ${candidateResult.error.message}`
      );
    }

    result.candidateLinking = candidateResult.data;

    const evidenceResult = await supabaseAdmin.rpc(
      "link_ipo_source_evidence_candidates"
    );

    if (evidenceResult.error) {
      throw new Error(
        `Evidence linking failed: ${evidenceResult.error.message}`
      );
    }

    result.evidenceLinking = evidenceResult.data;
    result.success = true;
  } catch (error) {
    result.error =
      error instanceof Error
        ? error.message
        : "Unknown automatic linking error";
  }

  await writeLog(
    "SEBI Automatic Candidate Evidence Linking",
    result.success ? "success" : "failed",
    result.success
      ? "Automatic candidate and eligible evidence linking completed. Verification and publication unchanged."
      : result.error || "Automatic linking failed."
  );

  return result;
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

    if (filings.size === 0) {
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
    let documentErrors = 0;

    const documentStatusCounts: Record<string, number> = {};

    for (const filing of filings.values()) {
      detected++;

      const document = await fetchDocumentClassification(
        filing.sourceUrl,
        filing.companyName
      );

      documentStatusCounts[document.status] =
        (documentStatusCounts[document.status] || 0) + 1;

      if (document.pdfUrl) documentFound++;
      if (document.ipoType) typeDetected++;
      else typeMissing++;

      if (
        document.status !== "type_detected" &&
        document.status !== "pdf_found_type_not_explicit"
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
        const hasVerifiedType = document.ipoType !== null;

        const documentEvidence = {
          source_name: "SEBI",
          source_url: document.pdfUrl,
          evidence_type: hasVerifiedType
            ? "drhp_document_ipo_type"
            : "drhp_document",
          field_name: hasVerifiedType ? "ipo_type" : "document_url",
          field_value: hasVerifiedType
            ? document.ipoType
            : document.pdfUrl,
          issuer_name: filing.companyName,
          is_official_source: true,
          content_hash: sha256(
            [
              "SEBI",
              "DRHP_DOCUMENT",
              document.pdfUrl,
              document.pdfHash || "unclassified",
              document.status,
            ].join("|")
          ),
          observed_at: collectedAt,
          metadata: {
            listing_page: filing.sourceUrl,
            document_url: document.pdfUrl,
            document_status: document.status,
            detected_ipo_type: document.ipoType,
            classification_signals: document.signals,
            pdf_sha256: document.pdfHash,
            issuer_match_verified: true,
            classification_method:
              "exact_issuer_phrase_in_pdf_opening_text",
          },
        };

        const documentSave = await saveCollectionRecord(
          queuePayload,
          documentEvidence
        );

        if (documentSave.evidence_inserted === true) {
          evidenceInserted++;
        } else {
          evidenceDuplicates++;
        }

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
          } else if (updatedRows && updatedRows.length > 0) {
            typeUpdated++;
          }
        }
      }
    }

    // Automatically link eligible queue records and evidence.
    // This does not verify evidence or publish IPO records.
    const automaticLinking = await runAutomaticLinking();

    const collectionMessage =
      `Detected: ${detected}, Inserted: ${inserted}, ` +
      `Duplicates: ${duplicates}, Evidence inserted: ${evidenceInserted}, ` +
      `Evidence duplicates: ${evidenceDuplicates}, ` +
      `PDF found: ${documentFound}, IPO types detected: ${typeDetected}, ` +
      `IPO types missing: ${typeMissing}, Pending types updated: ${typeUpdated}`;

    let matchingResult: unknown = null;
    let matchingError: string | null = null;

    try {
      matchingResult = await runIpoMatching();
    } catch (error) {
      matchingError =
        error instanceof Error
          ? error.message
          : "Unknown matching error";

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

    const overallSuccess =
      automaticLinking.success && !matchingError;

    return jsonResponse({
      success: true,
      status: overallSuccess ? "success" : "partial_success",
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
        documentErrors,
        documentStatusCounts,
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
      evidence_status: "unverified",
      automatic_verification: false,
      automatic_publication: false,
    });
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Unknown collection error";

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

    if (!auth.authorized) {
      return auth.response;
    }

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
