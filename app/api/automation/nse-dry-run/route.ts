import { NextRequest, NextResponse } from "next/server";
import { requireApiRole } from "@/lib/require-api-role";
import { createSupabaseServerClient } from "@/lib/supabase-server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NSE_URL =
  "https://www.nseindia.in/market-data/new-stock-exchange-listings-recent";

const NSE_ENDPOINTS = [
  {
    name: "current_ipo",
    path: "/api/ipo-current-issue",
  },
  {
    name: "upcoming_ipo",
    path: "/api/all-upcoming-issues?category=ipo",
  },
  {
    name: "past_issues",
    path: "/api/public-past-issues",
  },
];

const HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Accept-Language": "en-US,en;q=0.9",
  "Cache-Control": "no-cache",
};

type Row = Record<string, unknown>;

type NseRecord = {
  source: string;
  companyName: string;
  normalizedName: string;
  symbol: string | null;
  securityType: string;
  issueStartDate: string | null;
  issueEndDate: string | null;
  listingDate: string | null;
  issuePrice: string | null;
};

function response(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

function isRow(value: unknown): value is Row {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  );
}

function value(row: Row, ...keys: string[]): string | null {
  for (const key of keys) {
    const item = row[key];

    if (
      typeof item === "string" ||
      typeof item === "number"
    ) {
      const result = String(item).trim();

      if (result && result !== "-") {
        return result;
      }
    }
  }

  return null;
}

function normalizeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]/g, "");
}

function normalizeSymbol(symbol: string | null): string | null {
  if (!symbol) return null;

  return symbol.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function parseRecords(
  source: string,
  rows: Row[]
): NseRecord[] {
  return rows
    .map((row) => {
      const companyName = value(
        row,
        "companyName",
        "company"
      );

      if (!companyName) return null;

      const securityType =
        value(row, "securityType") ||
        value(row, "segment") ||
        value(row, "series") ||
        "UNKNOWN";

      return {
        source,
        companyName,
        normalizedName: normalizeName(companyName),
        symbol: normalizeSymbol(value(row, "symbol")),
        securityType: securityType.toUpperCase(),
        issueStartDate: value(
          row,
          "issueStartDate",
          "ipoStartDate"
        ),
        issueEndDate: value(
          row,
          "issueEndDate",
          "ipoEndDate"
        ),
        listingDate: value(row, "listingDate"),
        issuePrice: value(
          row,
          "issuePrice",
          "priceRange"
        ),
      };
    })
    .filter((item): item is NseRecord => item !== null);
}

function categoryOf(type: string): string {
  const normalized = type.toUpperCase();

  if (
    normalized === "SME" ||
    normalized === "ST" ||
    normalized === "SM"
  ) {
    return "SME";
  }

  if (
    normalized === "EQUITY" ||
    normalized === "EQ" ||
    normalized === "MAINBOARD"
  ) {
    return "MAINBOARD";
  }

  if (normalized.includes("DEBT") || normalized === "NCD") {
    return "DEBT";
  }

  if (normalized.includes("INVIT")) return "INVIT";
  if (normalized.includes("REIT")) return "REIT";

  return "UNKNOWN";
}

function duplicateSummary(records: NseRecord[]) {
  const names = new Map<string, number>();
  const symbols = new Map<string, number>();

  for (const record of records) {
    names.set(
      record.normalizedName,
      (names.get(record.normalizedName) || 0) + 1
    );

    if (record.symbol) {
      symbols.set(
        record.symbol,
        (symbols.get(record.symbol) || 0) + 1
      );
    }
  }

  return {
    duplicateCompanyNames: [...names.entries()]
      .filter(([, count]) => count > 1)
      .map(([name, count]) => ({ name, count }))
      .slice(0, 30),

    duplicateSymbols: [...symbols.entries()]
      .filter(([, count]) => count > 1)
      .map(([symbol, count]) => ({ symbol, count }))
      .slice(0, 30),
  };
}

async function fetchNseData() {
  const warmup = await fetch(NSE_URL, {
    headers: {
      ...HEADERS,
      Accept: "text/html,application/xhtml+xml",
    },
    cache: "no-store",
    redirect: "follow",
    signal: AbortSignal.timeout(25000),
  });

  if (!warmup.ok) {
    throw new Error(`NSE warmup HTTP ${warmup.status}`);
  }

  const cookies = warmup.headers.getSetCookie();
  const cookieHeader = cookies
    .map((cookie) => cookie.split(";")[0])
    .filter(Boolean)
    .join("; ");

  const apiOrigin = new URL(warmup.url).origin;
  const all: NseRecord[] = [];
  const endpointStats = [];

  for (const endpoint of NSE_ENDPOINTS) {
    const apiResponse = await fetch(
      apiOrigin + endpoint.path,
      {
        headers: {
          ...HEADERS,
          Accept: "application/json, text/plain, */*",
          Referer: warmup.url,
          Cookie: cookieHeader,
          "X-Requested-With": "XMLHttpRequest",
        },
        cache: "no-store",
        redirect: "follow",
        signal: AbortSignal.timeout(25000),
      }
    );

    const raw = await apiResponse.text();

    if (!apiResponse.ok) {
      throw new Error(
        `${endpoint.name} HTTP ${apiResponse.status}`
      );
    }

    let parsed: unknown;

    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`${endpoint.name} returned invalid JSON`);
    }

    if (!Array.isArray(parsed)) {
      throw new Error(`${endpoint.name} response is not an array`);
    }

    const rows = parsed.filter(isRow);
    const records = parseRecords(endpoint.name, rows);

    all.push(...records);

    endpointStats.push({
      endpoint: endpoint.name,
      httpStatus: apiResponse.status,
      rawRecords: rows.length,
      usableRecords: records.length,
    });
  }

  return {
    records: all,
    endpointStats,
    cookiesReceived: cookies.length,
    finalUrl: warmup.url,
  };
}

export async function GET(request: NextRequest) {
  const origin = request.headers.get("origin");

  if (origin && origin !== request.nextUrl.origin) {
    return response({ success: false, error: "Invalid origin" }, 403);
  }

  const auth = await requireApiRole(["owner", "admin"]);

  if (!auth.authorized) {
    return auth.response;
  }

  try {
    const { records, endpointStats, cookiesReceived, finalUrl } =
      await fetchNseData();

    const ipoRecords = records.filter((record) => {
      const category = categoryOf(record.securityType);

      return category === "SME" || category === "MAINBOARD";
    });

    const excludedRecords = records.filter((record) => {
      const category = categoryOf(record.securityType);

      return category !== "SME" && category !== "MAINBOARD";
    });

    const missing = {
      companyName: records.filter((r) => !r.companyName).length,
      symbol: records.filter((r) => !r.symbol).length,
      issueStartDate: records.filter((r) => !r.issueStartDate).length,
      issueEndDate: records.filter((r) => !r.issueEndDate).length,
      listingDate: records.filter((r) => !r.listingDate).length,
    };

    const categoryCounts: Record<string, number> = {};

    for (const record of records) {
      const category = categoryOf(record.securityType);

      categoryCounts[category] =
        (categoryCounts[category] || 0) + 1;
    }

    const historical = records.filter(
      (r) => r.source === "past_issues"
    );

    const sortedDates = historical
      .map((r) => r.issueStartDate)
      .filter((date): date is string => date !== null)
      .sort();

    const duplicates = duplicateSummary(records);

    // Read-only SEBI queue comparison.
    const supabase = await createSupabaseServerClient();

    const { data: queueRows, error: queueError } =
      await supabase
        .from("ipo_import_queue")
        .select("id, company_name, ipo_type, review_status")
        .eq("source_name", "SEBI")
        .limit(5000);

    if (queueError) {
      throw new Error(
        `SEBI queue read failed: ${queueError.message}`
      );
    }

    const queue = (queueRows || []).filter(
      (row) =>
        typeof row.company_name === "string" &&
        row.company_name.trim()
    );

    const queueByName = new Map<string, typeof queue>();

    for (const row of queue) {
      const normalized = normalizeName(row.company_name);

      const existing = queueByName.get(normalized) || [];
      existing.push(row);
      queueByName.set(normalized, existing);
    }

    let exactMatches = 0;
    let ambiguousMatches = 0;
    let unmatched = 0;

    const matchSamples: Row[] = [];

    for (const record of ipoRecords) {
      const matches =
        queueByName.get(record.normalizedName) || [];

      if (matches.length === 1) {
        exactMatches++;

        if (matchSamples.length < 30) {
          matchSamples.push({
            companyName: record.companyName,
            nseCategory: categoryOf(record.securityType),
            sebiCompanyName: matches[0].company_name,
            sebiIpoType: matches[0].ipo_type,
            reviewStatus: matches[0].review_status,
            matchType: "EXACT_NAME",
          });
        }
      } else if (matches.length > 1) {
        ambiguousMatches++;
      } else {
        unmatched++;
      }
    }

    const historicalNames = historical.map(
      (record) => record.companyName
    );

    const uniqueHistoricalNames = new Set(
      historicalNames.map(normalizeName)
    );

    return response({
      success: true,
      mode: "READ_ONLY_NSE_SEBI_DRY_RUN",
      nse: {
        finalUrl,
        cookiesReceived,
        endpointStats,
        totalRecords: records.length,
        ipoEligibleRecords: ipoRecords.length,
        excludedNonIpoRecords: excludedRecords.length,
        categoryCounts,
        missingFields: missing,
        historical: {
          totalRecords: historical.length,
          uniqueCompanyNames: uniqueHistoricalNames.size,
          oldestIssueStartDate: sortedDates[0] || null,
          newestIssueStartDate:
            sortedDates[sortedDates.length - 1] || null,
        },
        duplicates,
        excludedSamples: excludedRecords.slice(0, 15),
      },
      sebiMatching: {
        queueRowsRead: queue.length,
        exactNameMatches: exactMatches,
        ambiguousNameMatches: ambiguousMatches,
        unmatchedNseRecords: unmatched,
        matchSamples,
      },
      safety: {
        databaseWrites: 0,
        inserts: 0,
        updates: 0,
        deletes: 0,
        automaticApproval: false,
        automaticVerification: false,
        automaticPublication: false,
        linkingPerformed: false,
      },
    });
  } catch (error) {
    return response(
      {
        success: false,
        mode: "READ_ONLY_NSE_SEBI_DRY_RUN",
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
