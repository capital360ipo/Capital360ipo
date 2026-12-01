import { NextRequest, NextResponse } from "next/server";
import { requireApiRole } from "@/lib/require-api-role";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NSE_HOME = "https://www.nseindia.com";
const NSE_API = "https://www.nseindia.com/api";

const HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  Referer: NSE_HOME + "/",
};

const ENDPOINTS = [
  {
    name: "current_ipo",
    path: "/ipo-current-issue",
  },
  {
    name: "upcoming_ipo",
    path: "/all-upcoming-issues?category=ipo",
  },
  {
    name: "past_issues",
    path: "/public-past-issues",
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

export async function GET(request: NextRequest) {
  const origin = request.headers.get("origin");

  if (origin && origin !== request.nextUrl.origin) {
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
    const home = await fetch(NSE_HOME, {
      method: "GET",
      headers: {
        ...HEADERS,
        Accept: "text/html,application/xhtml+xml",
      },
      cache: "no-store",
      redirect: "follow",
      signal: AbortSignal.timeout(20000),
    });

    if (!home.ok) {
      throw new Error(
        `NSE homepage HTTP ${home.status}`
      );
    }

    const cookies = home.headers.getSetCookie();

    const cookieHeader = cookies
      .map((cookie) => cookie.split(";")[0])
      .join("; ");

    const results = [];

    for (const endpoint of ENDPOINTS) {
      try {
        const apiResponse = await fetch(
          NSE_API + endpoint.path,
          {
            method: "GET",
            headers: {
              ...HEADERS,
              Cookie: cookieHeader,
            },
            cache: "no-store",
            redirect: "follow",
            signal: AbortSignal.timeout(20000),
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
          path: endpoint.path,
          httpStatus: apiResponse.status,
          contentType,
          responseLength: raw.length,
          jsonReceived: parsed !== null,
          preview:
            parsed !== null
              ? JSON.stringify(parsed).slice(0, 2500)
              : raw.slice(0, 500),
        });
      } catch (error) {
        results.push({
          endpoint: endpoint.name,
          path: endpoint.path,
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
      homepageStatus: home.status,
      homepageFinalUrl: home.url,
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
            : "NSE test failed",
        databaseWrites: 0,
      },
      502
    );
  }
}
