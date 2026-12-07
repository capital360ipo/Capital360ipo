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

type IpoType = "SME" | "Mainboard";

type Listing = {
  source: string;
  listingDate: string;
  securityType: string;
  symbol: string;
  companyName: string;
  series: string;
  isin: string;
  ipoType: IpoType;
};

type QueueRecord = {
  id: string;
  company_name: string;
  ipo_type: string | null;
  candidate_id: string | null;
  review_status: string;
};

type NseRecentRecord = {
  instrument?: string;
  isin?: string;
  listing_date?: string;
  name?: string;
  series?: string;
  symbol?: string;
};

type NseForthcomingRecord = {
  companyName?: string;
  effectiveDate?: string;
  isin?: string;
  series?: string;
  symbol?: string;
  remark?: string | null;
};

const API_ENDPOINTS = {
  recent:
    "/api/new-listing-today?index=RecentListing",
  newIpo:
    "/api/new-listing-today-ipo?index=NewListing",
  forthcoming:
    "/api/new-listing-today?index=ForthListing",
};

function jsonResponse(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
    },
  });
}

function parseDate(value: unknown): string | null {
  if (typeof value !== "string") return null;

  const input = value.trim();

  const match = input.match(
    /^(\d{1,2})[-/\s]([A-Za-z]{3,}|[0-9]{1,2})[-/\s](\d{2,4})$/
  );

  if (!match) return null;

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

  const day = Number(match[1]);

  const month = /^\d+$/.test(match[2])
    ? Number(match[2])
    : months[match[2].slice(0, 3).toLowerCase()];

  let year = Number(match[3]);

  if (year < 100) {
    year += year >= 70 ? 1900 : 2000;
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

function classifyRecent(
  record: NseRecentRecord
): IpoType | null {
  const instrument = (record.instrument || "")
    .trim()
    .toLowerCase();

  if (instrument === "sme") return "SME";
  if (instrument === "equity") return "Mainboard";

  // Bonds, Mutual Funds and other instruments are excluded.
  return null;
}

function classifyForthcoming(
  record: NseForthcomingRecord
): IpoType | null {
  const series = (record.series || "")
    .trim()
    .toUpperCase();

  if (series === "ST" || series === "SM") {
    return "SME";
  }

  if (["EQ", "BE"].includes(series)) {
    return "Mainboard";
  }

  return null;
}

function normalizeRecentRecords(
  records: NseRecentRecord[]
): {
  listings: Listing[];
  rejected: number;
  excluded: number;
} {
  const listings: Listing[] = [];
  let rejected = 0;
  let excluded = 0;

  for (const record of records) {
    const ipoType = classifyRecent(record);

    if (!ipoType) {
      excluded++;
      continue;
    }

    const listingDate = parseDate(record.listing_date);
    const companyName = (record.name || "").trim();
    const symbol = (record.symbol || "").trim().toUpperCase();
    const isin = (record.isin || "").trim().toUpperCase();
    const series = (record.series || "").trim().toUpperCase();

    if (
      !listingDate ||
      companyName.length < 3 ||
      !/^[A-Z0-9._&-]{1,30}$/.test(symbol) ||
      !/^INE[A-Z0-9]{9}$/.test(isin)
    ) {
      rejected++;
      continue;
    }

    listings.push({
      source: "NSE Recent Listing",
      listingDate,
      securityType: record.instrument || "",
      symbol,
      companyName,
      series,
      isin,
      ipoType,
    });
  }

  return { listings, rejected, excluded };
}

function normalizeForthcomingRecords(
  records: NseForthcomingRecord[]
): {
  listings: Listing[];
  rejected: number;
  excluded: number;
} {
  const listings: Listing[] = [];
  let rejected = 0;
  let excluded = 0;

  for (const record of records) {
    const ipoType = classifyForthcoming(record);

    if (!ipoType) {
      excluded++;
      continue;
    }

    const listingDate = parseDate(record.effectiveDate);
    const companyName = (record.companyName || "").trim();
    const symbol = (record.symbol || "").trim().toUpperCase();
    const isin = (record.isin || "").trim().toUpperCase();
    const series = (record.series || "").trim().toUpperCase();

    if (
      !listingDate ||
      companyName.length < 3 ||
      !/^[A-Z0-9._&-]{1,30}$/.test(symbol) ||
      !/^INE[A-Z0-9]{9}$/.test(isin)
    ) {
      rejected++;
      continue;
    }

    listings.push({
      source: "NSE Forthcoming Listing",
      listingDate,
      securityType: ipoType === "SME" ? "SME" : "Equity",
      symbol,
      companyName,
      series,
      isin,
      ipoType,
    });
  }

  return { listings, rejected, excluded };
}

async function fetchApi(
  baseUrl: string,
  cookie: string,
  path: string
): Promise<{
  success: boolean;
  status: number;
  data: unknown[];
  error: string | null;
  responseLength: number;
}> {
  const apiUrl = new URL(path, baseUrl);

  const headers: Record<string, string> = {
    "User-Agent": HEADERS["User-Agent"],
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "en-US,en;q=0.9",
    "Cache-Control": "no-cache",
    Referer: baseUrl,
    Origin: new URL(baseUrl).origin,
    "X-Requested-With": "XMLHttpRequest",
  };

  if (cookie) {
    headers.Cookie = cookie;
  }

  const response = await fetch(apiUrl.toString(), {
    method: "GET",
    cache: "no-store",
    redirect: "follow",
    signal: AbortSignal.timeout(20000),
    headers,
  });

  const text = await response.text();

  let parsed: unknown;

  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      success: false,
      status: response.status,
      data: [],
      error: "NSE API returned invalid JSON.",
      responseLength: text.length,
    };
  }

  if (!response.ok) {
    return {
      success: false,
      status: response.status,
      data: [],
      error: `NSE API returned HTTP ${response.status}.`,
      responseLength: text.length,
    };
  }

  const data =
    parsed &&
    typeof parsed === "object" &&
    "data" in parsed &&
    Array.isArray((parsed as { data: unknown }).data)
      ? (parsed as { data: unknown[] }).data
      : [];

  return {
    success: true,
    status: response.status,
    data,
    error: null,
    responseLength: text.length,
  };
}

async function fetchNseListings() {
  const pageResponse = await fetch(NSE_URL, {
    method: "GET",
    cache: "no-store",
    redirect: "follow",
    signal: AbortSignal.timeout(30000),
    headers: HEADERS,
  });

  if (!pageResponse.ok) {
    throw new Error(
      `NSE page returned HTTP ${pageResponse.status}.`
    );
  }

  const html = await pageResponse.text();

  if (!html || html.length < 500) {
    throw new Error("NSE returned incomplete HTML.");
  }

  const responseHeaders = pageResponse.headers as Headers & {
    getSetCookie?: () => string[];
  };

  const cookieParts =
    typeof responseHeaders.getSetCookie === "function"
      ? responseHeaders.getSetCookie()
      : [pageResponse.headers.get("set-cookie") || ""];

  const cookie = cookieParts
    .map((part) => part.split(";")[0])
    .filter(Boolean)
    .join("; ");

  const [recentResult, newIpoResult, forthcomingResult] =
    await Promise.all([
      fetchApi(
        pageResponse.url,
        cookie,
        API_ENDPOINTS.recent
      ),
      fetchApi(
        pageResponse.url,
        cookie,
        API_ENDPOINTS.newIpo
      ),
      fetchApi(
        pageResponse.url,
        cookie,
        API_ENDPOINTS.forthcoming
      ),
    ]);

  const recent = normalizeRecentRecords(
    recentResult.data as NseRecentRecord[]
  );

  const forthcoming = normalizeForthcomingRecords(
    forthcomingResult.data as NseForthcomingRecord[]
  );

  const combined = [
    ...recent.listings,
    ...forthcoming.listings,
  ];

  // Remove duplicate entries from overlapping API results.
  const uniqueMap = new Map<string, Listing>();

  for (const listing of combined) {
    const key = `${listing.isin}|${listing.listingDate}`;

    if (!uniqueMap.has(key)) {
      uniqueMap.set(key, listing);
    }
  }

  return {
    listings: [...uniqueMap.values()],
    page: {
      status: pageResponse.status,
      finalUrl: pageResponse.url,
      htmlLength: html.length,
      cookieReceived: Boolean(cookie),
    },
    apiSummary: {
      recent: {
        success: recentResult.success,
        status: recentResult.status,
        received: recentResult.data.length,
        accepted: recent.listings.length,
        excluded: recent.excluded,
        rejected: recent.rejected,
        error: recentResult.error,
      },
      newIpo: {
        success: newIpoResult.success,
        status: newIpoResult.status,
        received: newIpoResult.data.length,
        sample: newIpoResult.data.slice(0, 3),
        error: newIpoResult.error,
        note:
          "New Listing IPO records are retained for inspection only until their field structure is confirmed.",
      },
      forthcoming: {
        success: forthcomingResult.success,
        status: forthcomingResult.status,
        received: forthcomingResult.data.length,
        accepted: forthcoming.listings.length,
        excluded: forthcoming.excluded,
        rejected: forthcoming.rejected,
        error: forthcomingResult.error,
      },
    },
  };
}

async function runDryRun() {
  const fetched = await fetchNseListings();
  const listings = fetched.listings;

  if (listings.length === 0) {
    return {
      success: true,
      mode: "READ_ONLY_DRY_RUN",
      detected: 0,
      matched: 0,
      unmatched: 0,
      ambiguous: 0,
      preview: [],
      queueRecordsChecked: 0,
      page: fetched.page,
      apiSummary: fetched.apiSummary,
      databaseWrites: 0,
      note: "No eligible Equity/SME listing records were found.",
    };
  }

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
      source: listing.source,
      listingDate: listing.listingDate,
      companyName: listing.companyName,
      symbol: listing.symbol,
      isin: listing.isin,
      series: listing.series,
      securityType: listing.securityType,
      ipoType: listing.ipoType,
      matchStatus,
      identityVerified: false,
      matchMethod:
        "Exact normalized company name + IPO type only",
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
    preview: preview.slice(0, 100),
    previewLimit: 100,
    queueRecordsChecked: queue.length,
    page: fetched.page,
    apiSummary: fetched.apiSummary,
    databaseWrites: 0,
    evidenceInserted: 0,
    lifecycleUpdates: 0,
    automaticPublication: 0,
    identityVerification: 0,
    note:
      "NSE listings are compared with the IPO queue only. A possible match does not prove IPO identity. No database records are changed.",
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
            "Link Mode is disabled. Only read-only dry-run is allowed.",
          databaseWrites: 0,
        },
        409
      );
    }

    const result = await runDryRun();

    return jsonResponse(
      {
        success: result.success,
        source: "NSE Recent and Forthcoming Listings",
        collection: result,
        message: "Read-only NSE API dry run completed.",
      },
      200
    );
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Unknown NSE listing error.";

    console.error("NSE listing dry run failed:", message);

    return jsonResponse(
      {
        success: false,
        source: "NSE Recent and Forthcoming Listings",
        error: message,
        databaseWrites: 0,
      },
      502
    );
  }
}
