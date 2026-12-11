
export const NSE_BASE = "https://www.nseindia.in";
export const NSE_ADS_CSV_PATH = "/api/public-issue-advertisement";

export type Board = "MAINBOARD" | "SME" | "UNKNOWN";

export interface PublicIssueAd {
  companyName: string;
  issueType: string;
  boardRaw: string;
  board: Board;
  draftOfferDocDate: string;
}

const REQUIRED_HEADERS = [
  "NAME OF THE COMPANY",
  "TYPE OF ISSUE",
  "TYPE OF BOARD",
  "Draft Offer Document Date",
] as const;

const BROWSER_HEADERS: HeadersInit = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
  Accept: "text/csv,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  Referer: `${NSE_BASE}/companies-listing/corporate-public-issue-advertisements`,
};

const CACHE_DURATION_MS = 30 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_CSV_LENGTH = 5 * 1024 * 1024;

let cachedCsv: {
  value: string;
  expiresAt: number;
} | null = null;

let pendingRequest: Promise<string> | null = null;

/**
 * RFC-4180 style CSV parser.
 * Handles quoted commas, escaped quotes and multiline fields.
 */
export function parseCsv(input: string): string[][] {
  const text = input.replace(/^\uFEFF/, "");

  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let insideQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];

    if (insideQuotes) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          insideQuotes = false;
        }
      } else {
        field += char;
      }

      continue;
    }

    if (char === '"') {
      if (field.length > 0) {
        throw new Error("Invalid CSV: unexpected quote.");
      }

      insideQuotes = true;
      continue;
    }

    if (char === ",") {
      row.push(field);
      field = "";
      continue;
    }

    if (char === "\n" || char === "\r") {
      if (char === "\r" && text[i + 1] === "\n") {
        i++;
      }

      row.push(field);

      if (row.some((value) => value.trim() !== "")) {
        rows.push(row);
      }

      row = [];
      field = "";
      continue;
    }

    field += char;
  }

  if (insideQuotes) {
    throw new Error("Invalid CSV: unclosed quoted field.");
  }

  row.push(field);

  if (row.some((value) => value.trim() !== "")) {
    rows.push(row);
  }

  return rows;
}

function normalizeHeader(value: string): string {
  return value.replace(/^\uFEFF/, "").trim().toLowerCase();
}

export function classifyBoard(raw: string): Board {
  const value = raw.trim().toLowerCase();

  if (value === "sme board" || value === "sme") {
    return "SME";
  }

  if (value === "main board" || value === "mainboard") {
    return "MAINBOARD";
  }

  return "UNKNOWN";
}

function validateCsv(csvText: string): string[][] {
  if (!csvText.trim()) {
    throw new Error("NSE returned an empty CSV.");
  }

  if (csvText.length > MAX_CSV_LENGTH) {
    throw new Error("NSE CSV is larger than the allowed 5 MB.");
  }

  const rows = parseCsv(csvText);

  if (rows.length < 2) {
    throw new Error("NSE CSV contains no data rows.");
  }

  const headers = rows[0].map(normalizeHeader);

  const missing = REQUIRED_HEADERS.filter(
    (required) => !headers.includes(normalizeHeader(required))
  );

  if (missing.length > 0) {
    throw new Error(
      `NSE CSV is missing required columns: ${missing.join(", ")}`
    );
  }

  return rows;
}

async function downloadCsv(): Promise<string> {
  const url = new URL(NSE_ADS_CSV_PATH, NSE_BASE);
  url.searchParams.set("csv", "true");

  const response = await fetch(url, {
    method: "GET",
    headers: BROWSER_HEADERS,
    redirect: "follow",
    cache: "no-store",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`NSE responded with HTTP ${response.status}.`);
  }

  const contentType = response.headers.get("content-type") ?? "";

  if (!contentType.toLowerCase().includes("text/csv")) {
    throw new Error(
      `Expected NSE CSV but received "${contentType || "unknown"}".`
    );
  }

  const csvText = (await response.text()).replace(/^\uFEFF/, "");

  validateCsv(csvText);

  return csvText;
}

/**
 * Uses a 30-minute in-memory cache per running server instance.
 * Concurrent requests share the same pending download.
 */
export async function fetchPublicIssueAdsCsv(): Promise<string> {
  const now = Date.now();

  if (cachedCsv && cachedCsv.expiresAt > now) {
    return cachedCsv.value;
  }

  if (pendingRequest) {
    return pendingRequest;
  }

  pendingRequest = downloadCsv();

  try {
    const csv = await pendingRequest;

    cachedCsv = {
      value: csv,
      expiresAt: Date.now() + CACHE_DURATION_MS,
    };

    return csv;
  } finally {
    pendingRequest = null;
  }
}

export function toRecords(csvText: string): PublicIssueAd[] {
  const rows = validateCsv(csvText);

  const headers = rows[0].map(normalizeHeader);

  const indexOf = (name: string) =>
    headers.indexOf(normalizeHeader(name));

  const companyIndex = indexOf("NAME OF THE COMPANY");
  const issueIndex = indexOf("TYPE OF ISSUE");
  const boardIndex = indexOf("TYPE OF BOARD");
  const dateIndex = indexOf("Draft Offer Document Date");

  return rows.slice(1).map((row) => {
    const companyName = (row[companyIndex] ?? "").trim();
    const issueType = (row[issueIndex] ?? "").trim();
    const boardRaw = (row[boardIndex] ?? "").trim();

    return {
      companyName,
      issueType,
      boardRaw,
      board: classifyBoard(boardRaw),
      draftOfferDocDate: (row[dateIndex] ?? "").trim(),
    };
  }).filter((record) => record.companyName !== "");
}
