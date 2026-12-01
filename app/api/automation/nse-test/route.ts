import { NextRequest, NextResponse } from "next/server";
import { requireApiRole } from "@/lib/require-api-role";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const WARMUP_URL =
  "https://www.nseindia.com/market-data/new-stock-exchange-listings-recent";

const HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  "Cache-Control": "no-cache",
};

const ENDPOINTS = [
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

function jsonResponse(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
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
    // Warm up using the Recent Listing page,
    // not the NSE homepage.
    const warmup = await fetch(WARMUP_URL, {
      method: "GET",
      headers: {
        ...HEADERS,
        Accept: "text/html,application/xhtml+xml",
      },
      cache: "no-store",
      redirect: "follow",
      signal: AbortSignal.timeout(25000),
    });

    const finalUrl = warmup.url;
    const apiOrigin = new URL(finalUrl).origin;

    const cookies = warmup.headers.getSetCookie();

    const cookieHeader = cookies
      .map((cookie) => cookie.split(";")[0])
      .filter(Boolean)
      .join("; ");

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
              Referer: finalUrl,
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

        const contentType =
          apiResponse.headers.get("content-type") || "";

        const raw = await apiResponse.text();

        let parsed: unknown = null;

        try {
          parsed = JSON.parse(raw);
        } catch {
          parsed = null;
        }

        results.push({
          endpoint: endpoint.name,
          url: apiOrigin + endpoint.path,
          httpStatus: apiResponse.status,
          contentType,
          responseLength: raw.length,
          jsonReceived: parsed !== null,
          preview:
            parsed !== null
              ? JSON.stringify(parsed).slice(0, 3000)
              : raw.slice(0, 500),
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
      mode: "READ_ONLY_NSE_API_TEST",
      warmupStatus: warmup.status,
      warmupFinalUrl: finalUrl,
      cookiesReceived: cookies.length,
      endpointsTested: results.length,
      results,
      databaseWrites: 0,
      automaticApproval: false,
      automaticVerification: false,
      automaticPublication: false,
    });
  } catch (error) {
    return jsonResponse(
      {
        success: false,
        mode: "READ_ONLY_NSE_API_TEST",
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
