import "server-only";

import { NextRequest, NextResponse } from "next/server";
import { requireApiRole } from "@/lib/require-api-role";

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

const API_ENDPOINTS = [
  {
    name: "Recent Listing",
    path: "/api/new-listing-today?index=RecentListing",
  },
  {
    name: "New Listing IPO",
    path: "/api/new-listing-today-ipo?index=NewListing",
  },
  {
    name: "Forthcoming Listing",
    path: "/api/new-listing-today?index=ForthListing",
  },
];

function jsonResponse(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
    },
  });
}

function inspectJson(value: unknown): {
  topLevelType: string;
  topLevelKeys: string[];
  arrays: Array<{
    path: string;
    count: number;
    firstItemKeys: string[];
    firstItem: unknown;
  }>;
} {
  const arrays: Array<{
    path: string;
    count: number;
    firstItemKeys: string[];
    firstItem: unknown;
  }> = [];

  function walk(item: unknown, path: string, depth: number) {
    if (depth > 5 || arrays.length >= 20) return;

    if (Array.isArray(item)) {
      if (item.length > 0) {
        const first = item[0];

        arrays.push({
          path,
          count: item.length,
          firstItemKeys:
            first && typeof first === "object" && !Array.isArray(first)
              ? Object.keys(first as Record<string, unknown>)
              : [],
          firstItem: first,
        });
      }

      return;
    }

    if (item && typeof item === "object") {
      for (const [key, child] of Object.entries(
        item as Record<string, unknown>
      )) {
        walk(child, path ? `${path}.${key}` : key, depth + 1);
      }
    }
  }

  const topLevelKeys =
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.keys(value as Record<string, unknown>)
      : [];

  walk(value, "root", 0);

  return {
    topLevelType: Array.isArray(value)
      ? "array"
      : value === null
        ? "null"
        : typeof value,
    topLevelKeys,
    arrays,
  };
}

async function inspectNseApi(
  pageUrl: string,
  cookie: string,
  endpoint: { name: string; path: string }
) {
  const apiUrl = new URL(endpoint.path, pageUrl);

  const allowedHosts = [
    "www.nseindia.com",
    "www.nseindia.in",
    "nseindia.com",
    "nseindia.in",
  ];

  if (!allowedHosts.includes(apiUrl.hostname)) {
    return {
      name: endpoint.name,
      success: false,
      error: "Unexpected NSE API host.",
    };
  }

  try {
    const headers: Record<string, string> = {
      "User-Agent": HEADERS["User-Agent"],
      Accept: "application/json, text/plain, */*",
      "Accept-Language": "en-US,en;q=0.9",
      "Cache-Control": "no-cache",
      Referer: pageUrl,
      Origin: new URL(pageUrl).origin,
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

    const contentType =
      response.headers.get("content-type");

    const responseText = await response.text();

    let parsedJson: unknown = null;
    let jsonError: string | null = null;

    try {
      parsedJson = JSON.parse(responseText);
    } catch {
      jsonError = "Response was not valid JSON.";
    }

    return {
      name: endpoint.name,
      success: response.ok && parsedJson !== null,
      status: response.status,
      finalUrl: response.url,
      contentType,
      responseLength: responseText.length,
      jsonError,
      jsonInspection:
        parsedJson !== null
          ? inspectJson(parsedJson)
          : null,
      responsePreview:
        parsedJson !== null
          ? JSON.stringify(parsedJson).slice(0, 6000)
          : responseText.slice(0, 3000),
    };
  } catch (error) {
    return {
      name: endpoint.name,
      success: false,
      error:
        error instanceof Error
          ? error.message
          : "Unknown NSE API request error.",
    };
  }
}

async function runDiagnostic() {
  const pageResponse = await fetch(NSE_URL, {
    method: "GET",
    cache: "no-store",
    redirect: "follow",
    signal: AbortSignal.timeout(30000),
    headers: HEADERS,
  });

  if (!pageResponse.ok) {
    throw new Error(
      `NSE page returned HTTP ${pageResponse.status}`
    );
  }

  const html = await pageResponse.text();

  if (!html || html.length < 500) {
    throw new Error(
      `NSE returned incomplete HTML. Length: ${html.length}`
    );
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

  const apiResults = [];

  for (const endpoint of API_ENDPOINTS) {
    const result = await inspectNseApi(
      pageResponse.url,
      cookie,
      endpoint
    );

    apiResults.push(result);
  }

  return {
    success: apiResults.some((item) => item.success),
    mode: "READ_ONLY_API_DIAGNOSTIC",
    page: {
      status: pageResponse.status,
      finalUrl: pageResponse.url,
      htmlLength: html.length,
      cookieReceived: Boolean(cookie),
    },
    apiResults,
    databaseWrites: 0,
    note:
      "NSE APIs were inspected only. No database records were inserted, updated, or deleted.",
  };
}

export async function POST(request: NextRequest) {
  const origin = request.headers.get("origin");

  if (!origin || origin !== request.nextUrl.origin) {
    return jsonResponse(
      {
        success: false,
        error: "Invalid request origin.",
      },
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
            "Only dry-run diagnostic mode is allowed. Link Mode is disabled.",
          databaseWrites: 0,
        },
        409
      );
    }

    const result = await runDiagnostic();

    return jsonResponse(
      {
        success: result.success,
        source: "NSE Listing API Diagnostic",
        collection: result,
        message: result.success
          ? "NSE API inspection completed."
          : "NSE page fetched, but API inspection did not return valid JSON.",
      },
      200
    );
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Unknown NSE diagnostic error.";

    console.error("NSE API diagnostic failed:", message);

    return jsonResponse(
      {
        success: false,
        source: "NSE Listing API Diagnostic",
        error: message,
        databaseWrites: 0,
      },
      502
    );
  }
}
