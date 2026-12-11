
import { NextRequest, NextResponse } from "next/server";
import {
  fetchPublicIssueAdsCsv,
  toRecords,
} from "@/lib/nsePublicIssueAds";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

const CACHE_HEADERS = {
  "Cache-Control": "public, s-maxage=1800, stale-while-revalidate=600",
};

function normalizeCompanyName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export async function GET(req: NextRequest) {
  const format = req.nextUrl.searchParams.get("format");
  const company = req.nextUrl.searchParams.get("company")?.trim() ?? "";

  if (company.length > 120) {
    return NextResponse.json(
      { error: "Company search must be 120 characters or less." },
      { status: 400 }
    );
  }

  if (format && format !== "csv") {
    return NextResponse.json(
      { error: "Unsupported format. Use format=csv or omit format." },
      { status: 400 }
    );
  }

  try {
    const csv = await fetchPublicIssueAdsCsv();

    if (format === "csv") {
      return new NextResponse(csv, {
        status: 200,
        headers: {
          ...CACHE_HEADERS,
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition":
            'attachment; filename="nse-public-issue-ads.csv"',
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    let data = toRecords(csv);

    if (company) {
      const search = normalizeCompanyName(company);

      data = data.filter((record) =>
        normalizeCompanyName(record.companyName).includes(search)
      );
    }

    return NextResponse.json(
      {
        success: true,
        source:
          "https://www.nseindia.in/api/public-issue-advertisement?csv=true",
        fetchedAt: new Date().toISOString(),
        count: data.length,
        data,
      },
      {
        status: 200,
        headers: CACHE_HEADERS,
      }
    );
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Unable to retrieve NSE public issue advertisements.";

    return NextResponse.json(
      {
        success: false,
        error: message,
      },
      {
        status: 502,
        headers: {
          "Cache-Control": "no-store",
        },
      }
    );
  }
}
