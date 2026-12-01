import { NextRequest, NextResponse } from "next/server";
import { requireApiRole } from "@/lib/require-api-role";
import { createSupabaseServerClient } from "@/lib/supabase-server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NSE_PAGE_URL =
  "https://www.nseindia.in/market-data/new-stock-exchange-listings-recent";

const NSE_ENDPOINTS = [
  { source: "CURRENT", url: "https://www.nseindia.in/api/ipo-current-issue" },
  { source: "UPCOMING", url: "https://www.nseindia.in/api/all-upcoming-issues?category=ipo" },
  { source: "PAST", url: "https://www.nseindia.in/api/public-past-issues" },
] as const;

const PAGE_SIZE = 500;
const MAX_QUEUE_PAGES = 100;

type JsonRecord = Record<string, unknown>;

type NseRecord = {
  source: string;
  companyName: string;
  normalizedName: string;
  symbol: string;
  category: string;
  issueStartDate: string;
  issueEndDate: string;
  listingDate: string;
  issuePrice: string;
};

type QueueRecord = {
  id: string;
  company_name: string;
  ipo_type: string | null;
  review_status: string | null;
};

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getValue(row: JsonRecord, keys: string[]): unknown {
  for (const key of keys) {
    if (row[key] !== undefined && row[key] !== null) return row[key];
  }
  return null;
}

function getText(row: JsonRecord, keys: string[]): string {
  const value = getValue(row, keys);
  if (typeof value === "string" || typeof value === "number") {
    return String(value).trim();
  }
  return "";
}

function normalizeName(value: string): string {
  return value.toLowerCase()
    .replace(/&/g, " and ")
    .replace(/\b(limited|ltd)\b/g, "")
    .replace(/[^a-z0-9]/g, "")
    .trim();
}

function normalizeType(value: string | null | undefined): string {
  const text = (value || "").toLowerCase().replace(/[^a-z]/g, "");
  if (text.includes("sme") || text === "sm" || text === "st") return "SME";
  if (text.includes("mainboard") || text === "equity" || text === "eq") return "MAINBOARD";
  return "UNKNOWN";
}

function categoryOf(value: string): string {
  const text = value.toLowerCase().replace(/[^a-z]/g, "");
  if (text.includes("sme") || text === "sm" || text === "st") return "SME";
  if (text.includes("equity") || text.includes("mainboard") || text === "eq") return "MAINBOARD";
  if (text.includes("debt") || text.includes("ncd")) return "DEBT";
  if (text.includes("invit")) return "INVIT";
  if (text.includes("reit")) return "REIT";
  return "UNKNOWN";
}

function parseDate(value: string): string {
  if (!value) return "";
  const input = value.trim();

  const isoMatch = input.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    const day = Number(isoMatch[3]);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (
      date.getUTCFullYear() === year &&
      date.getUTCMonth() === month - 1 &&
      date.getUTCDate() === day
    ) return date.toISOString().slice(0, 10);
    return "";
  }

  const monthMap: Record<string, number> = {
    JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
    JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
  };

  const namedMonth = input.match(/^(\d{1,2})[-/\s]([A-Za-z]{3})[-/\s](\d{4})$/);
  if (namedMonth) {
    const day = Number(namedMonth[1]);
    const month = monthMap[namedMonth[2].toUpperCase()];
    const year = Number(namedMonth[3]);
    if (!month) return "";
    const date = new Date(Date.UTC(year, month - 1, day));
    if (
      date.getUTCFullYear() === year &&
      date.getUTCMonth() === month - 1 &&
      date.getUTCDate() === day
    ) return date.toISOString().slice(0, 10);
    return "";
  }

  const numeric = input.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (numeric) {
    const day = Number(numeric[1]);
    const month = Number(numeric[2]);
    const year = Number(numeric[3]);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (
      date.getUTCFullYear() === year &&
      date.getUTCMonth() === month - 1 &&
      date.getUTCDate() === day
    ) return date.toISOString().slice(0, 10);
  }

  return "";
}

function extractRows(payload: unknown): JsonRecord[] {
  if (Array.isArray(payload)) return payload.filter(isRecord);
  if (!isRecord(payload)) return [];

  const possibleKeys = [
    "data", "records", "result", "ipoList",
    "ipo_list", "issues", "results",
  ];

  for (const key of possibleKeys) {
    const value = payload[key];
    if (Array.isArray(value)) return value.filter(isRecord);
    if (isRecord(value)) {
      const nested = extractRows(value);
      if (nested.length > 0) return nested;
    }
  }
  return [];
}

function convertNseRecord(row: JsonRecord, source: string): NseRecord | null {
  const companyName = getText(row, [
    "companyName", "company_name", "company", "name",
    "Company Name", "issuerName",
  ]);
  if (!companyName) return null;

  const rawType = getText(row, [
    "securityType", "security_type", "series", "Series",
    "type", "issueType", "board",
  ]);

  return {
    source,
    companyName,
    normalizedName: normalizeName(companyName),
    symbol: getText(row, [
      "symbol", "Symbol", "scrip", "scripCode", "securitySymbol",
    ]),
    category: categoryOf(rawType),

    issueStartDate: parseDate(getText(row, [
      "ipoStartDate",
      "issueStartDate",
      "issue_start_date",
      "issueOpenDate",
      "openDate",
      "startDate",
      "date",
    ])),

    issueEndDate: parseDate(getText(row, [
      "ipoEndDate",
      "issueEndDate",
      "issue_end_date",
      "issueCloseDate",
      "closeDate",
      "endDate",
    ])),

    listingDate: parseDate(getText(row, [
      "listingDate", "listing_date", "listDate",
    ])),

    issuePrice: getText(row, [
      "issuePrice",
      "issue_price",
      "priceRange",
      "price",
      "issuePriceRange",
      "priceBand",
    ]),
  };
}

// Diagnostic only: show field names and date-related values from raw NSE data.
function rawValuePreview(value: unknown): unknown {
  if (typeof value === "string") return value.slice(0, 200);
  if (typeof value === "number" || typeof value === "boolean" || value === null) {
    return value;
  }

  try {
    return JSON.stringify(value).slice(0, 300);
  } catch {
    return String(value).slice(0, 200);
  }
}

function buildRawDiagnostics(rows: JsonRecord[]) {
  return {
    rawRecordCount: rows.length,
    sampleCount: Math.min(rows.length, 3),
    samples: rows.slice(0, 3).map((row, index) => {
      const entries = Object.entries(row);
      const dateRelatedFields: JsonRecord = {};

      for (const [key, value] of entries) {
        if (/date|open|close|issue|listing|offer|start|end|period/i.test(key)) {
          dateRelatedFields[key] = rawValuePreview(value);
        }
      }

      return {
        sampleNumber: index + 1,
        allFieldNames: entries.map(([key]) => key),
        dateRelatedFields,
      };
    }),
  };
}

async function fetchNseData() {
  const warmup = await fetch(NSE_PAGE_URL, {
    method: "GET",
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36",
      Accept: "text/html,application/xhtml+xml",
    },
    cache: "no-store",
    signal: AbortSignal.timeout(20000),
  });

  if (!warmup.ok) throw new Error(`NSE warmup failed: HTTP ${warmup.status}`);

  const cookieHeader = warmup.headers.get("set-cookie") || "";
  const cookies = cookieHeader
    .split(/,(?=[^;]+=[^;]+)/)
    .map((item) => item.split(";")[0].trim())
    .filter(Boolean)
    .join("; ");

  const headers: Record<string, string> = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36",
    Accept: "application/json, text/plain, */*",
    Referer: NSE_PAGE_URL,
    "X-Requested-With": "XMLHttpRequest",
  };

  if (cookies) headers.Cookie = cookies;

  const allRecords: NseRecord[] = [];
  const endpointSummary: Record<string, { received: number; usable: number; skipped: number }> = {};
  let pastRawDiagnostics: ReturnType<typeof buildRawDiagnostics> | null = null;

  for (const endpoint of NSE_ENDPOINTS) {
    const response = await fetch(endpoint.url, {
      method: "GET",
      headers,
      cache: "no-store",
      signal: AbortSignal.timeout(30000),
    });

    if (!response.ok) {
      throw new Error(`NSE ${endpoint.source} API failed: HTTP ${response.status}`);
    }

    const payload: unknown = await response.json();
    const rows = extractRows(payload);

    if (endpoint.source === "PAST") {
      pastRawDiagnostics = buildRawDiagnostics(rows);
    }

    let usable = 0;
    for (const row of rows) {
      const converted = convertNseRecord(row, endpoint.source);
      if (converted) {
        allRecords.push(converted);
        usable++;
      }
    }

    endpointSummary[endpoint.source] = {
      received: rows.length,
      usable,
      skipped: rows.length - usable,
    };
  }

  return {
    records: allRecords,
    endpointSummary,
    pastRawDiagnostics,
  };
}

async function fetchAllSebIQueue() {
  const supabase = await createSupabaseServerClient();
  const records: QueueRecord[] = [];
  let pagesRead = 0;
  let exactCount: number | null = null;
  let capped = false;

  for (let page = 0; page < MAX_QUEUE_PAGES; page++) {
    const from = page * PAGE_SIZE;
    const to = from + PAGE_SIZE - 1;

    const result = await supabase
      .from("ipo_import_queue")
      .select("id, company_name, ipo_type, review_status", page === 0 ? { count: "exact" } : undefined)
      .eq("source_name", "SEBI")
      .order("id", { ascending: true })
      .range(from, to);

    if (result.error) throw new Error(`SEBI queue read failed: ${result.error.message}`);

    if (page === 0 && typeof result.count === "number") exactCount = result.count;

    const rows = (result.data || []) as QueueRecord[];
    records.push(...rows);
    pagesRead++;

    if (rows.length < PAGE_SIZE) break;
    if (page === MAX_QUEUE_PAGES - 1) capped = true;
  }

  return { records, pagesRead, exactCount, capped };
}

function buildDuplicateAnalysis(records: NseRecord[]) {
  const companyGroups = new Map<string, NseRecord[]>();
  const issueGroups = new Map<string, NseRecord[]>();
  const symbolGroups = new Map<string, NseRecord[]>();

  for (const record of records) {
    const companyKey = `${record.normalizedName}|${record.category}`;
    const companyList = companyGroups.get(companyKey) || [];
    companyList.push(record);
    companyGroups.set(companyKey, companyList);

    const issueKey = [
      record.normalizedName, record.category,
      record.issueStartDate, record.issueEndDate,
    ].join("|");
    const issueList = issueGroups.get(issueKey) || [];
    issueList.push(record);
    issueGroups.set(issueKey, issueList);

    if (record.symbol) {
      const symbolKey = record.symbol.toLowerCase();
      const symbolList = symbolGroups.get(symbolKey) || [];
      symbolList.push(record);
      symbolGroups.set(symbolKey, symbolList);
    }
  }

  const repeatedCompanies = [...companyGroups.entries()]
    .filter(([, items]) => items.length > 1)
    .map(([key, items]) => ({
      key,
      count: items.length,
      companyName: items[0].companyName,
      category: items[0].category,
      sources: [...new Set(items.map((item) => item.source))],
    }));

  const repeatedIssueKeys = [...issueGroups.entries()]
    .filter(([, items]) => items.length > 1)
    .map(([key, items]) => ({
      key,
      count: items.length,
      companyName: items[0].companyName,
      category: items[0].category,
      sources: [...new Set(items.map((item) => item.source))],
      symbols: [...new Set(items.map((item) => item.symbol).filter(Boolean))],
    }));

  const repeatedSymbols = [...symbolGroups.entries()]
    .filter(([, items]) => new Set(items.map((item) => item.normalizedName)).size > 1)
    .map(([symbol, items]) => ({
      symbol,
      companies: [...new Set(items.map((item) => item.companyName))],
      categories: [...new Set(items.map((item) => item.category))],
    }));

  return {
    repeatedCompanyNameGroups: repeatedCompanies.length,
    repeatedCompanyNameSamples: repeatedCompanies.slice(0, 20),
    repeatedIssueKeyGroups: repeatedIssueKeys.length,
    repeatedIssueKeySamples: repeatedIssueKeys.slice(0, 20),
    reusedSymbolGroups: repeatedSymbols.length,
    reusedSymbolSamples: repeatedSymbols.slice(0, 20),
  };
}

function buildSebIMatching(nseRecords: NseRecord[], queueRecords: QueueRecord[]) {
  const queueByName = new Map<string, QueueRecord[]>();

  for (const queue of queueRecords) {
    const normalized = normalizeName(queue.company_name || "");
    if (!normalized) continue;
    const list = queueByName.get(normalized) || [];
    list.push(queue);
    queueByName.set(normalized, list);
  }

  let exactNameMatches = 0;
  let typeConfirmedMatches = 0;
  let typeMissingMatches = 0;
  let typeConflictMatches = 0;
  let ambiguousMatches = 0;
  let unmatched = 0;

  const matchSamples: JsonRecord[] = [];
  const unmatchedSamples: JsonRecord[] = [];
  const conflictSamples: JsonRecord[] = [];

  for (const nse of nseRecords) {
    const matches = queueByName.get(nse.normalizedName) || [];

    if (matches.length === 0) {
      unmatched++;
      if (unmatchedSamples.length < 20) {
        unmatchedSamples.push({
          companyName: nse.companyName,
          category: nse.category,
          source: nse.source,
        });
      }
      continue;
    }

    exactNameMatches++;
    if (matches.length > 1) ambiguousMatches++;

    const queueTypes = matches.map((item) => normalizeType(item.ipo_type));
    const nseType = nse.category;

    if (nseType !== "MAINBOARD" && nseType !== "SME") {
      typeMissingMatches++;
      if (matchSamples.length < 20) {
        matchSamples.push({
          companyName: nse.companyName,
          nseType,
          queueMatches: matches.length,
          result: "NAME_MATCH_TYPE_NOT_COMPARABLE",
        });
      }
      continue;
    }

    if (queueTypes.includes(nseType)) {
      typeConfirmedMatches++;
      if (matchSamples.length < 20) {
        matchSamples.push({
          companyName: nse.companyName,
          nseType,
          queueMatches: matches.length,
          result: "NAME_AND_TYPE_MATCH",
        });
      }
    } else if (queueTypes.every((type) => type === "UNKNOWN")) {
      typeMissingMatches++;
      if (matchSamples.length < 20) {
        matchSamples.push({
          companyName: nse.companyName,
          nseType,
          queueMatches: matches.length,
          result: "NAME_MATCH_QUEUE_TYPE_MISSING",
        });
      }
    } else {
      typeConflictMatches++;
      if (conflictSamples.length < 20) {
        conflictSamples.push({
          companyName: nse.companyName,
          nseType,
          queueTypes,
          queueMatches: matches.length,
        });
      }
    }
  }

  return {
    queueRecordsChecked: queueRecords.length,
    exactNameMatches,
    typeConfirmedMatches,
    typeMissingMatches,
    typeConflictMatches,
    ambiguousMatches,
    unmatched,
    matchSamples,
    conflictSamples,
    unmatchedSamples,
  };
}

export async function GET(request: NextRequest) {
  try {
    const origin = request.headers.get("origin");
    const fetchSite = request.headers.get("sec-fetch-site");

    if (
      (origin && origin !== request.nextUrl.origin) ||
      (!origin && fetchSite !== "same-origin")
    ) {
      return NextResponse.json(
        { success: false, error: "Invalid request origin." },
        { status: 403 }
      );
    }

    const auth = await requireApiRole(["owner", "admin"]);
    if (!auth.authorized) return auth.response;

    const nseResult = await fetchNseData();
    const allRecords = nseResult.records;

    const ipoRecords = allRecords.filter(
      (record) => record.category === "MAINBOARD" || record.category === "SME"
    );

    const categoryCounts = {
      MAINBOARD: ipoRecords.filter((record) => record.category === "MAINBOARD").length,
      SME: ipoRecords.filter((record) => record.category === "SME").length,
    };

    const historicalRecords = allRecords.filter((record) => record.source === "PAST");
    const datedHistorical = historicalRecords
      .map((record) => record.issueStartDate)
      .filter(Boolean)
      .sort();

    const listingDatesAvailable = historicalRecords.filter((record) => Boolean(record.listingDate)).length;
    const listingDatesMissing = historicalRecords.length - listingDatesAvailable;

    const queueResult = await fetchAllSebIQueue();
    const matching = buildSebIMatching(ipoRecords, queueResult.records);
    const duplicates = buildDuplicateAnalysis(allRecords);

    const missingFields = {
      companyName:
        nseResult.endpointSummary.CURRENT.skipped +
        nseResult.endpointSummary.UPCOMING.skipped +
        nseResult.endpointSummary.PAST.skipped,
      symbol: allRecords.filter((record) => !record.symbol).length,
      issueStartDate: allRecords.filter((record) => !record.issueStartDate).length,
      issueEndDate: allRecords.filter((record) => !record.issueEndDate).length,
      listingDate: historicalRecords.filter((record) => !record.listingDate).length,
    };

    return NextResponse.json(
      {
        success: true,
        mode: "READ_ONLY_NSE_SEBI_DRY_RUN",
        generatedAt: new Date().toISOString(),
        nse: {
          endpointSummary: nseResult.endpointSummary,
          totalRecords: allRecords.length,
          ipoEligibleRecords: ipoRecords.length,
          excludedNonIpoRecords: allRecords.length - ipoRecords.length,
          categoryCounts,
          historical: {
            total: historicalRecords.length,
            uniqueCompanyNames: new Set(historicalRecords.map((record) => record.normalizedName)).size,
            listingDatesAvailable,
            listingDatesMissing,
            oldestIssueStartDate: datedHistorical[0] || null,
            newestIssueStartDate: datedHistorical[datedHistorical.length - 1] || null,
          },
          missingFields,
          duplicates,
          preview: ipoRecords.slice(0, 30),
          rawDiagnostics: {
            PAST: nseResult.pastRawDiagnostics,
          },
        },
        sebiMatching: {
          ...matching,
          queuePagination: {
            pagesRead: queueResult.pagesRead,
            exactVisibleCount: queueResult.exactCount,
            rowsRead: queueResult.records.length,
            cappedAtPageLimit: queueResult.capped,
          },
        },
        safety: {
          databaseAccess: "READ_ONLY",
          databaseWrites: false,
          inserted: 0,
          updated: 0,
          deleted: 0,
          autoLinked: 0,
          evidenceCreated: 0,
          approvalsChanged: 0,
          verificationChanged: 0,
          ipoLifecycleChanged: 0,
          publicListingsChanged: 0,
        },
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    console.error("NSE dry-run error:", error);
    return NextResponse.json(
      {
        success: false,
        mode: "READ_ONLY_NSE_SEBI_DRY_RUN",
        error: error instanceof Error ? error.message : "Unknown NSE dry-run error.",
        safety: {
          databaseAccess: "READ_ONLY",
          databaseWrites: false,
          inserted: 0,
          updated: 0,
          deleted: 0,
        },
      },
      { status: 500 }
    );
  }
}
