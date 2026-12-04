import "server-only";

import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { requireApiRole } from "@/lib/require-api-role";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const EVIDENCE_SELECT = `
  id,
  queue_id,
  source_name,
  source_url,
  evidence_type,
  field_name,
  field_value,
  issuer_name,
  is_official_source,
  validation_status,
  observed_at,
  candidate_id,
  document_type,
  underlying_document_type,
  document_classification_status,
  issuer_identity_status,
  detected_ipo_type,
  classification_source_url,
  metadata,
  created_at
`;

type RouteContext = {
  params: Promise<{ id: string }>;
};

export async function GET(
  request: NextRequest,
  context: RouteContext
) {
  try {
    const auth = await requireApiRole(["owner", "admin"]);

    if (!auth.authorized) {
      return auth.response;
    }

    const { id } = await context.params;

    const uuidPattern =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    if (!uuidPattern.test(id)) {
      return NextResponse.json(
        { success: false, error: "Invalid evidence ID." },
        { status: 400 }
      );
    }

    const { data: record, error: recordError } = await supabaseAdmin
      .from("ipo_source_evidence")
      .select(EVIDENCE_SELECT)
      .eq("id", id)
      .eq("source_name", "SEBI")
      .maybeSingle();

    if (recordError) {
      console.error("SEBI evidence detail error:", recordError);

      return NextResponse.json(
        { success: false, error: "Unable to load evidence record." },
        { status: 500 }
      );
    }

    if (!record) {
      return NextResponse.json(
        { success: false, error: "Evidence record not found." },
        { status: 404 }
      );
    }

    let relatedEvidence: typeof record[] = [];

    if (record.queue_id) {
      const { data: related, error: relatedError } = await supabaseAdmin
        .from("ipo_source_evidence")
        .select(EVIDENCE_SELECT)
        .eq("queue_id", record.queue_id)
        .eq("source_name", "SEBI")
        .order("created_at", { ascending: true });

      if (relatedError) {
        console.error("Related SEBI evidence error:", relatedError);

        return NextResponse.json(
          { success: false, error: "Unable to load related evidence." },
          { status: 500 }
        );
      }

      relatedEvidence = related || [];
    }

    return NextResponse.json({
      success: true,
      mode: "READ_ONLY_SEBI_EVIDENCE_DETAIL",
      database_writes: false,
      database_updates: 0,
      database_inserts: 0,
      database_deletes: 0,
      record,
      related_evidence: relatedEvidence,
      related_count: relatedEvidence.length,
    });
  } catch (error) {
    console.error("SEBI evidence detail route error:", error);

    return NextResponse.json(
      { success: false, error: "Internal server error." },
      { status: 500 }
    );
  }
}
