
import { NextRequest, NextResponse } from "next/server";
import {
  fetchPublicIssueAdsCsv,
  toRecords,
} from "@/lib/nsePublicIssueAds";
import { createSupabaseServerClient } from "@/lib/supabase-server";
import { supabaseAdmin } from "@/lib/supabase-admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

function normalizeCompanyName(value: string): string {
  return value
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/\b(private|limited|ltd|pvt)\b/g, "")
    .replace(/[^a-z0-9]/g, "");
}

export async function GET(_req: NextRequest) {
  try {
    // 1. Authenticate the logged-in user
    const supabase = await createSupabaseServerClient();

    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json(
        { success: false, error: "Authentication required." },
        { status: 401 }
      );
    }

    // 2. Only owner and admin can run verification
    const { data: profile, error: profileError } =
      await supabaseAdmin
        .from("profiles")
        .select("role")
        .eq("id", user.id)
        .single();

    if (
      profileError ||
      !profile ||
      !["owner", "admin"].includes(profile.role)
    ) {
      return NextResponse.json(
        { success: false, error: "Access denied." },
        { status: 403 }
      );
    }

    // 3. Fetch NSE CSV
    const csv = await fetchPublicIssueAdsCsv();
    const nseRecords = toRecords(csv).filter(
      (record) =>
        record.issueType.trim().toUpperCase() === "IPO" &&
        record.board !== "UNKNOWN"
    );

    // 4. Read only eligible SEBI queue records
    const { data: sebiRecords, error: dbError } =
      await supabaseAdmin
        .from("ipo_import_queue")
        .select(
          "id, company_name, source_name, detected_status, ipo_type, review_status, pdf_status"
        )
        .eq("source_name", "SEBI")
        .eq("detected_status", "drhp_filed")
        .eq("review_status", "pending")
        .eq("pdf_status", "verified")
        .is("ipo_type", null)
        .limit(500);

    if (dbError) {
      throw new Error(
        `Supabase read failed: ${dbError.message}`
      );
    }

    const matched: Array<Record<string, unknown>> = [];
    const notFound: Array<Record<string, unknown>> = [];
    const conflicts: Array<Record<string, unknown>> = [];

    // 5. Exact normalized company-name matching
    for (const sebi of sebiRecords ?? []) {
      const sebiName = normalizeCompanyName(
        sebi.company_name ?? ""
      );

      if (!sebiName) {
        notFound.push({
          queueId: sebi.id,
          companyName: sebi.company_name,
          reason: "SEBI company name is empty.",
        });
        continue;
      }

      const matches = nseRecords.filter(
        (nse) =>
          normalizeCompanyName(nse.companyName) === sebiName
      );

      if (matches.length === 0) {
        notFound.push({
          queueId: sebi.id,
          companyName: sebi.company_name,
          reason: "No exact normalized company match on NSE.",
        });
        continue;
      }

      const boards = [...new Set(
        matches.map((record) => record.board)
      )];

      if (boards.length !== 1) {
        conflicts.push({
          queueId: sebi.id,
          companyName: sebi.company_name,
          reason: "NSE returned conflicting board classifications.",
          nseMatches: matches,
        });
        continue;
      }

      matched.push({
        queueId: sebi.id,
        companyName: sebi.company_name,
        currentIpoType: sebi.ipo_type,
        nseCompanyName: matches[0].companyName,
        proposedIpoType:
          matches[0].board === "MAINBOARD"
            ? "Mainboard"
            : "SME",
        nseBoardRaw: matches[0].boardRaw,
        draftOfferDocDate: matches[0].draftOfferDocDate,
        sebiPdfStatus: sebi.pdf_status,
        result: "MATCHED",
      });
    }

    // 6. Report only. No INSERT, UPDATE or DELETE.
    return NextResponse.json(
      {
        success: true,
        mode: "READ_ONLY",
        databaseChanges: false,
        source: "NSE Public Issue Advertisement CSV",
        fetchedAt: new Date().toISOString(),
        summary: {
          nseIpoRecords: nseRecords.length,
          sebiEligibleRecords: (sebiRecords ?? []).length,
          matched: matched.length,
          notFound: notFound.length,
          conflicts: conflicts.length,
        },
        matched,
        notFound,
        conflicts,
      },
      {
        status: 200,
        headers: {
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      }
    );
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "NSE board verification failed.";

    return NextResponse.json(
      {
        success: false,
        databaseChanges: false,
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
