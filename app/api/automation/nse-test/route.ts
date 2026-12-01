import { NextRequest, NextResponse } from "next/server";
import { requireApiRole } from "@/lib/require-api-role";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NSE_URL =
  "https://www.nseindia.in/market-data/new-stock-exchange-listings-recent";

const ENDPOINTS = [
  { name: "current_ipo", path: "/api/ipo-current-issue" },
  {
    name: "upcoming_ipo",
    path: "/api/all-upcoming-issues?category=ipo",
  },
  { name: "past_issues", path: "/api/public-past-issues" },
];

const HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Accept-Language": "en-US,en;q=0.9",
  "Cache-Control": "no-cache",
};

type RecordData = Record<string, unknown>;

function jsonResponse(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

function isRecord(value: unknown): value is RecordData {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  );
}

function getString(
  record: RecordData,
  key: string
): string | null {
  const value = record[key];

  if (
    typeof value !== "string" &&
    typeof value !== "number"
  ) {
    return null;
  }

  const text = String(value).trim();

  return text && text !== "-" ? text : null;
}

function analyzeRecords(
  endpoint: string,
  records: RecordData[]
) {
  const securityCounts: Record<string, number> = {};
  const listingDateCounts: Record<string, number> = {};
  const samples: RecordData[] = [];

  let listingDateAvailable = 0;
  let listingDateMissing = 0;

  for (const record of records) {
    const securityType =
      getString(record, "securityType") ||
      getString(record, "segment") ||
      getString(record, "series") ||
      "UNKNOWN";

    securityCounts[securityType] =
      (securityCounts[securityType] || 0) + 1;

    const listingDate =
      getString(record, "listingDate");

    if (listingDate) {
      listingDateAvailable++;
      listingDateCounts[listingDate] =
        (listingDateCounts[listingDate] || 0) + 1;
    } else {
      listingDateMissing++;
    }

    if (samples.length < 8) {
      samples.push({
        companyName:
          getString(record, "companyName") ||
          getString(record, "company"),
        symbol: getString(record, "symbol"),
        securityType:
          getString(record, "securityType"),
        segment: getString(record, "segment"),
        series: getString(record, "series"),
        issueStartDate:
          getString(record, "issueStartDate") ||
          getString(record, "ipoStartDate"),
        issueEndDate:
          getString(record, "issueEndDate") ||
          getString(record, "ipoEndDate"),
        listingDate,
        issuePrice:
          getString(record, "issuePrice") ||
          getString(record, "priceRange"),
      });
    }
  }

  return {
    endpoint,
    totalRecords: records.length,
    securityTypeCounts: securityCounts,
    listingDateAvailable,
    listingDateMissing,
    sampleRecords: samples,
    fields:
      records.length > 0
        ? Object.keys(records[0])
        : [],
  };
}

export async function GET(request: NextRequest) {
  const origin = request.headers.get("origin");

  if (origin && origin !== request.nextUrl.origin) {
    return jsonResponse(
      { success: false, error: "Invalid origin" },
      403
    );
  }

  const auth = await requireApiRole(["owner", "admin"]);

  if (!auth.authorized) {
    return auth.response;
  }

  try {
    const warmup = await fetch(NSE_URL, {
      method: "GET",
      headers: {
        ...HEADERS,
        Accept: "text/html,application/xhtml+xml",
      },
      cache: "no-store",
      redirect: "follow",
      signal: AbortSignal.timeout(25000),
    });

    if (!warmup.ok) {
      throw new Error(
        `NSE warmup failed: HTTP ${warmup.status}`
      );
    }

    const cookies = warmup.headers.getSetCookie();
    const cookieHeader = cookies
      .map((cookie) => cookie.split(";")[0])
      .filter(Boolean)
      .join("; ");

    const apiOrigin = new URL(warmup.url).origin;
    const results = [];

    for (const endpoint of ENDPOINTS) {
      try {
        const apiResponse = await fetch(
          apiOrigin + endpoint.path,
          {
            method: "GET",
            headers: {
              ...HEADERS,
              Accept: "application/json, text/plain, */*",
              Referer: warmup.url,
              Cookie: cookieHeader,
              "X-Requested-With": "XMLHttpRequest",
              "Sec-Fetch-Dest": "empty",
              "Sec-Fetch-Mode": "cors",
              "Sec-Fetch-Site": "same-origin",
            },
            cache: "no-store",
            redirect: "follow",
            signal: AbortSignal.timeout(25000),
          }
        );

        const raw = await apiResponse.text();

        let parsed: unknown = null;

        try {
          parsed = JSON.parse(raw);
        } catch {
          parsed = null;
        }

        if (!apiResponse.ok || parsed === null) {
          results.push({
            endpoint: endpoint.name,
            httpStatus: apiResponse.status,
            jsonReceived: false,
            responseLength: raw.length,
            error: "API response was not valid JSON",
          });
          continue;
        }

        const records = Array.isArray(parsed)
          ? parsed.filter(isRecord)
          : [];

        results.push({
          ...analyzeRecords(endpoint.name, records),
          httpStatus: apiResponse.status,
          jsonReceived: true,
          responseLength: raw.length,
          isArray: Array.isArray(parsed),
          topLevelKeys: isRecord(parsed)
            ? Object.keys(parsed)
            : [],
        });
      } catch (error) {
        results.push({
          endpoint: endpoint.name,
          error:
            error instanceof Error
              ? error.message
              : "Unknown error",
        });
      }
    }

    return jsonResponse({
      success: true,
      mode: "READ_ONLY_NSE_DATA_ANALYSIS",
      warmupStatus: warmup.status,
      finalUrl: warmup.url,
      cookiesReceived: cookies.length,
      results,
      databaseWrites: 0,
      automaticApproval: false,
      automaticVerification: false,
      automaticPublication: false,
      note:
        "All records are analyzed in memory only. No database changes are made.",
    });
  } catch (error) {
    return jsonResponse(
      {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Unknown error",
        databaseWrites: 0,
      },
      502
    );
  }
}
