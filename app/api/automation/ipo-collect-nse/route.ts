import "server-only";

import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { requireApiRole } from "@/lib/require-api-role";
import { normalizeCompanyName } from "@/lib/ipo-matching";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NSE_URL =
  "https://www.nseindia.in/market-data/new-stock-exchange-listings-recent";

const HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept:
    "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "Cache-Control": "no-cache",
  Referer: "https://www.nseindia.in/",
};

type Listing = {
  listingDate: string;
  securityType: string;
  symbol: string;
  companyName: string;
  series: string;
  isin: string;
  ipoType: "SME" | "Mainboard";
};

type QueueRecord = {
  id: string;
  company_name: string;
  ipo_type: string | null;
  candidate_id: string | null;
  review_status: string;
};

function jsonResponse(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
    },
  });
}

function cleanText(value: string): string {
  return value
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;|&#160;|&#xA0;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function parseDate(value: string): string | null {
  const input = value.trim();

  let match = input.match(
    /^(\d{1,2})[-/\s]([A-Za-z]{3,}|[0-9]{1,2})[-/\s](\d{4})$/
  );

  let day: number;
  let month: number;
  let year: number;

  if (match) {
    const months: Record<string, number> = {
      jan: 1, feb: 2, mar: 3, apr: 4,
      may: 5, jun: 6, jul: 7, aug: 8,
      sep: 9, oct: 10, nov: 11, dec: 12,
    };

    day = Number(match[1]);
    month = /^\d+$/.test(match[2])
      ? Number(match[2])
      : months[match[2].slice(0, 3).toLowerCase()];
    year = Number(match[3]);
  } else {
    match = input.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);

    if (!match) return null;

    year = Number(match[1]);
    month = Number(match[2]);
    day = Number(match[3]);
  }

  if (
    !Number.isInteger(day) ||
    !Number.isInteger(month) ||
    year < 1900 ||
    year > 2100 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return null;
  }

  const date = new Date(Date.UTC(year, month - 1, day));

  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }

  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function extractCells(row: string): string[] {
  return [
    ...row.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi),
  ].map((cell) => cleanText(cell[1]));
}

function parseListings(html: string): {
  listings: Listing[];
  diagnostic: Record<string, unknown>;
} {
  const rows = html.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) || [];

  const tableCount = (html.match(/<table\b/gi) || []).length;

  const rowsWithCells = rows
    .map(extractCells)
    .filter((cells) => cells.length >= 6);

  const listings: Listing[] = [];
  let dateCandidates = 0;
  let securityTypeCandidates = 0;
  let rejectedRows = 0;

  for (const cells of rowsWithCells) {
    const listingDate = parseDate(cells[0]);

    if (!listingDate) continue;
    dateCandidates++;

    const securityType = cells[1].trim();
    const symbol = cells[2].trim().toUpperCase();
    const companyName = cells[3].trim();
    const series = cells[4].trim().toUpperCase();
    const isin = cells[5].trim().toUpperCase();

    const normalizedSecurityType = securityType.toLowerCase();

    if (!["equity", "sme"].includes(normalizedSecurityType)) {
      continue;
    }

    securityTypeCandidates++;

    if (
      !companyName ||
      companyName.length < 3 ||
      !/^[A-Z0-9._&-]{1,30}$/.test(symbol) ||
      !/^INE[A-Z0-9]{9}$/.test(isin)
    ) {
      rejectedRows++;
      continue;
    }

    if (["N0", "N1", "N2", "N3"].includes(series)) {
      continue;
    }

    const ipoType: "SME" | "Mainboard" =
      normalizedSecurityType === "sme" ||
      ["ST", "SM"].includes(series)
        ? "SME"
        : "Mainboard";

    listings.push({
      listingDate,
      securityType,
      symbol,
      companyName,
      series,
      isin,
      ipoType,
    });
  }

  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);

  const scriptSources = [
    ...html.matchAll(
      /<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi
    ),
  ].map((match) => match[1]);

  const recentListingPosition = html.search(
    /recent listing|date of listing/i
  );

  const recentListingSnippet =
    recentListingPosition >= 0
      ? cleanText(
          html.slice(
            Math.max(0, recentListingPosition - 1500),
            recentListingPosition + 5000
          )
        )
      : null;

  const jsonMarkers = [
    ...html.matchAll(
      /(?:fetch|axios\.get|\$\.ajax|XMLHttpRequest|application\/json)/gi
    ),
  ]
    .slice(0, 30)
    .map((match) => ({
      marker: match[0],
      position: match.index,
    }));

  const apiReferences = [
    ...html.matchAll(
      /["']([^"' ]*(?:api|json|listing|equity|market-data)[^"' ]*)["']/gi
    ),
  ]
    .slice(0, 50)
    .map((match) => match[1]);

  const diagnostic = {
    htmlLength: html.length,
    tableCount,
    totalRows: rows.length,
    rowsWithSixOrMoreCells: rowsWithCells.length,
    dateCandidates,
    equityOrSmeCandidates: securityTypeCandidates,
    rejectedRows,
    parsedListings: listings.length,
    pageTitle: titleMatch ? cleanText(titleMatch[1]) : null,
    headerSamples: rowsWithCells.slice(0, 3),
    htmlContainsRecentListing:
      /recent listing|date of listing/i.test(html),
    htmlContainsAccessDenied:
      /access denied|captcha|request blocked/i.test(html),
    htmlContainsJavaScript:
      /__NEXT_DATA__|application\/json|<script/i.test(html),
    scriptSources: scriptSources.slice(0, 50),
    recentListingSnippet,
    jsonMarkers,
    apiReferences: [...new Set(apiReferences)],
  };

  return { listings, diagnostic };
}

// Inspect the actual NSE listing JavaScript file.
async function inspectListingScript(
  pageUrl: string,
  scriptSources: string[]
) {
  const sourcePath = scriptSources.find((src) =>
    /liveMarketNewListingToday\.js/i.test(src)
  );

  if (!sourcePath) {
    return {
      success: false,
      error: "NSE listing JavaScript file not found in page HTML.",
    };
  }

  try {
    const scriptUrl = new URL(sourcePath, pageUrl);

    const allowedHosts = [
      "www.nseindia.com",
      "www.nseindia.in",
      "nseindia.com",
      "nseindia.in",
    ];

    if (!allowedHosts.includes(scriptUrl.hostname)) {
      return {
        success: false,
        error: "Unexpected JavaScript host.",
      };
    }

    const response = await fetch(scriptUrl.toString(), {
      method: "GET",
      cache: "no-store",
      redirect: "follow",
      signal: AbortSignal.timeout(20000),
      headers: {
        ...HEADERS,
        Accept: "*/*",
        Referer: pageUrl,
      },
    });

    if (!response.ok) {
      return {
        success: false,
        status: response.status,
        sourceUrl: scriptUrl.toString(),
        error: "Could not fetch NSE listing JavaScript.",
      };
    }

    const js = await response.text();

    const endpointMatches = [
      ...js.matchAll(
        /["'`]([^"'`]*(?:\/api\/|api\/|market-data|listing|equity|ipo)[^"'`]*)["'`]/gi
      ),
    ]
      .slice(0, 100)
      .map((match) => match[1]);

    const requestMatches = [
      ...js.matchAll(
        /(?:fetch|ajax|axios\.get|url)\s*[\(:=][\s\S]{0,300}/gi
      ),
    ]
      .slice(0, 20)
      .map((match) => match[0].slice(0, 500));

    return {
      success: true,
      status: response.status,
      sourceUrl: scriptUrl.toString(),
      contentType: response.headers.get("content-type"),
      scriptLength: js.length,
      endpointCandidates: [...new Set(endpointMatches)].slice(0, 60),
      requestCodeSamples: requestMatches,
    };
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof Error
          ? error.message
          : "Unknown JavaScript inspection error.",
    };
  }
}

async function fetchNseListings() {
  let response: Response;

  try {
    response = await fetch(NSE_URL, {
      method: "GET",
      cache: "no-store",
      redirect: "follow",
      signal: AbortSignal.timeout(30000),
      headers: HEADERS,
    });
  } catch (error) {
    const err = error as Error & {
      cause?: { code?: string; message?: string };
    };

    throw new Error(
      `NSE network request failed: ${err.message}. ` +
      `Cause: ${err.cause?.code || err.cause?.message || "Not available"}`
    );
  }

  if (!response.ok) {
    throw new Error(
      `NSE returned HTTP ${response.status}. Final URL: ${response.url}`
    );
  }

  const html = await response.text();

  if (!html || html.length < 500) {
    throw new Error(
      `NSE returned incomplete HTML. Length: ${html.length}`
    );
  }

  const parsed = parseListings(html);

  const scriptInspection = await inspectListingScript(
    response.url,
    (parsed.diagnostic.scriptSources as string[]) || []
  );

  return {
    ...parsed,
    scriptInspection,
    fetchInfo: {
      status: response.status,
      finalUrl: response.url,
      contentType: response.headers.get("content-type"),
    },
  };
}

// READ-ONLY DRY RUN ONLY.
async function runDryRun() {
  const fetched = await fetchNseListings();

  if (fetched.listings.length === 0) {
    return {
      success: false,
      mode: "READ_ONLY_DIAGNOSTIC",
      message: "NSE page fetched, but listing parser found zero valid rows.",
      fetchInfo: fetched.fetchInfo,
      diagnostic: fetched.diagnostic,
      scriptInspection: fetched.scriptInspection,
      databaseWrites: 0,
    };
  }

  const listings = fetched.listings;

  const { data: queueRows, error: queueError } =
    await supabaseAdmin
      .from("ipo_import_queue")
      .select(
        "id, company_name, ipo_type, candidate_id, review_status"
      )
      .in("review_status", ["pending", "approved"])
      .limit(5000);

  if (queueError) {
    throw new Error(
      `IPO queue read failed: ${queueError.message}`
    );
  }

  const queue = (queueRows || []) as QueueRecord[];

  let matched = 0;
  let unmatched = 0;
  let ambiguous = 0;

  const preview = listings.map((listing) => {
    const normalizedName = normalizeCompanyName(
      listing.companyName
    );

    const possibleMatches = queue.filter((item) => {
      if (!item.ipo_type) return false;

      return (
        normalizeCompanyName(item.company_name) === normalizedName &&
        item.ipo_type.toLowerCase() === listing.ipoType.toLowerCase()
      );
    });

    let matchStatus:
      | "possible_match"
      | "unmatched"
      | "ambiguous";

    let matchedQueue: {
      id: string;
      companyName: string;
      candidateId: string | null;
      reviewStatus: string;
    } | null = null;

    if (possibleMatches.length === 0) {
      unmatched++;
      matchStatus = "unmatched";
    } else if (possibleMatches.length > 1) {
      ambiguous++;
      matchStatus = "ambiguous";
    } else {
      matched++;
      matchStatus = "possible_match";

      matchedQueue = {
        id: possibleMatches[0].id,
        companyName: possibleMatches[0].company_name,
        candidateId: possibleMatches[0].candidate_id,
        reviewStatus: possibleMatches[0].review_status,
      };
    }

    return {
      listingDate: listing.listingDate,
      companyName: listing.companyName,
      symbol: listing.symbol,
      isin: listing.isin,
      series: listing.series,
      securityType: listing.securityType,
      ipoType: listing.ipoType,
      matchStatus,
      identityVerified: false,
      matchMethod: "Exact normalized company name + IPO type only",
      matchedQueue,
    };
  });

  return {
    success: true,
    mode: "READ_ONLY_DRY_RUN",
    detected: listings.length,
    matched,
    unmatched,
    ambiguous,
    preview: preview.slice(0, 50),
    previewLimit: 50,
    queueRecordsChecked: queue.length,
    fetchInfo: fetched.fetchInfo,
    diagnostic: fetched.diagnostic,
    scriptInspection: fetched.scriptInspection,
    databaseWrites: 0,
    evidenceInserted: 0,
    lifecycleUpdates: 0,
    automaticPublication: 0,
    identityVerification: 0,
    note:
      "Possible matches are based only on company name and IPO type. No database records are changed.",
  };
}

export async function POST(request: NextRequest) {
  const origin = request.headers.get("origin");

  if (!origin || origin !== request.nextUrl.origin) {
    return jsonResponse(
      { success: false, error: "Invalid request origin." },
      403
    );
  }

  const auth = await requireApiRole(["owner", "admin"]);

  if (!auth.authorized) {
    return auth.response;
  }

  try {
    let body: { mode?: string } = {};

    try {
      body = await request.clone().json();
    } catch {
      body = {};
    }

    const requestedMode =
      request.nextUrl.searchParams.get("mode") ||
      body.mode ||
      "dry-run";

    if (requestedMode !== "dry-run") {
      return jsonResponse(
        {
          success: false,
          error:
            "Link Mode is temporarily disabled during NSE parser diagnostics. Use dry-run only.",
        },
        409
      );
    }

    const result = await runDryRun();

    return jsonResponse(
      {
        success: result.success,
        source: "NSE Recent Equity Listings",
        collection: result,
        message: result.success
          ? "Read-only NSE listing dry run completed."
          : "NSE diagnostic completed. Parser needs further inspection.",
      },
      result.success ? 200 : 502
    );
  } catch (error) {
    const err = error as Error & {
      cause?: { code?: string; message?: string };
    };

    const message = err.message || "Unknown NSE listing error";

    console.error("NSE listing diagnostic failed:", {
      message,
      cause: err.cause,
      stack: err.stack,
    });

    return jsonResponse(
      {
        success: false,
        source: "NSE Recent Equity Listings",
        error: message,
        cause: err.cause?.code || err.cause?.message || null,
        databaseWrites: 0,
      },
      502
    );
  }
}
