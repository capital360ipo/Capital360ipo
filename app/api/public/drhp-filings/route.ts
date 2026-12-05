
import "server-only";

import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type QueueRow = {
  id: string;
  company_name: string;
  drhp_filed_date: string | null;
  raw_payload: Record<string, unknown> | null;
};

type EvidenceRow = {
  queue_id: string;
  source_url: string | null;
  evidence_type: string;
  is_official_source: boolean | null;
  issuer_name: string | null;
};

function normalizeName(value: string) {
  return value
    .toLowerCase()
    .replace(/limited|ltd\.?/g, "")
    .replace(/[^a-z0-9]/g, "");
}

function isOfficialSEBIUrl(value: string | null) {
  if (!value) return false;

  try {
    const url = new URL(value);

    return (
      url.protocol === "https:" &&
      url.hostname === "www.sebi.gov.in" &&
      url.pathname.startsWith("/filings/public-issues/")
    );
  } catch {
    return false;
  }
}

export async function GET() {
  try {
    const { data: queueRows, error: queueError } =
      await supabaseAdmin
        .from("ipo_import_queue")
        .select(
          "id, company_name, drhp_filed_date, raw_payload"
        )
        .eq("source_name", "SEBI")
        .eq("detected_status", "drhp_filed")
        .not("drhp_filed_date", "is", null)
        .order("drhp_filed_date", { ascending: false })
        .limit(100);

    if (queueError) throw queueError;

    const rows = (queueRows || []) as QueueRow[];

    if (rows.length === 0) {
      return NextResponse.json(
        { success: true, filings: [] },
        { headers: { "Cache-Control": "no-store" } }
      );
    }

    const ids = rows.map((row) => row.id);

    const { data: evidenceRows, error: evidenceError } =
      await supabaseAdmin
        .from("ipo_source_evidence")
        .select(
          "queue_id, source_url, evidence_type, is_official_source, issuer_name"
        )
        .in("queue_id", ids)
        .eq("evidence_type", "drhp_filing_listing")
        .eq("is_official_source", true);

    if (evidenceError) throw evidenceError;

    const evidence = (evidenceRows || []) as EvidenceRow[];
    const result = new Map<
      string,
      {
        company_name: string;
        drhp_filed_date: string;
        source_url: string;
        status: string;
      }
    >();

    for (const row of rows) {
      if (!row.company_name || !row.drhp_filed_date) continue;

      const payload = row.raw_payload || {};
      const title =
        typeof payload.title === "string" ? payload.title : "";

      // Addendum ko fresh filing ke roop mein display nahi karna.
      if (
        /addendum/i.test(row.company_name) ||
        /addendum/i.test(title)
      ) {
        continue;
      }

      const matchingEvidence = evidence.find((item) => {
        if (item.queue_id !== row.id) return false;
        if (!isOfficialSEBIUrl(item.source_url)) return false;

        // Agar evidence mein issuer name diya hai,
        // to company name se match hona chahiye.
        if (
          item.issuer_name &&
          normalizeName(item.issuer_name) !==
            normalizeName(row.company_name)
        ) {
          return false;
        }

        return true;
      });

      if (!matchingEvidence?.source_url) continue;

      const key = normalizeName(row.company_name);

      if (!key || result.has(key)) continue;

      result.set(key, {
        company_name: row.company_name,
        drhp_filed_date: row.drhp_filed_date,
        source_url: matchingEvidence.source_url,
        status: "Verification Pending",
      });
    }

    const filings = Array.from(result.values()).sort((a, b) =>
      b.drhp_filed_date.localeCompare(a.drhp_filed_date)
    );

    return NextResponse.json(
      { success: true, filings },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    console.error("Public SEBI filings API error:", error);

    return NextResponse.json(
      {
        success: false,
        error: "SEBI filings load nahi ho paayi.",
      },
      { status: 500 }
    );
  }
}
