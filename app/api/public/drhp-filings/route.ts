import "server-only";

import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Assessment = {
  queue_id: string;
  lifecycle_stage: string;
  assessment_status: string;
  identity_match_status: string;
  effective_date: string | null;
  source_summary: string | null;
  evidence_ids: string[];
};

type Evidence = {
  id: string;
  queue_id: string;
  source_url: string | null;
  document_type: string | null;
  document_classification_status: string;
  issuer_identity_status: string;
  validation_status: string;
  is_official_source: boolean;
};

type Queue = {
  id: string;
  company_name: string;
  ipo_type: string | null;
  drhp_filed_date: string | null;
  detected_status: string | null;
};

function normalizeName(value: string) {
  return value.toLowerCase()
    .replace(/\b(private|limited|ltd|pvt|company|corporation)\b/g, "")
    .replace(/[^a-z0-9]/g, "");
}

function publicStage(stage: string) {
  if (stage === "drhp_filed") return "DRHP Filed";
  if (stage === "udrhp_filed") return "UDRHP-I Filed";
  if (stage === "rhp_filed") return "RHP Filed";
  return null;
}

export async function GET() {
  try {
    const { data: assessments, error: assessmentError } =
      await supabaseAdmin
        .from("ipo_lifecycle_assessments")
        .select(
          "queue_id, lifecycle_stage, assessment_status, identity_match_status, effective_date, source_summary, evidence_ids"
        )
        .eq("assessment_status", "verified")
        .eq("identity_match_status", "matched")
        .in("lifecycle_stage", ["drhp_filed", "udrhp_filed", "rhp_filed"])
        .order("assessed_at", { ascending: false });

    if (assessmentError) throw assessmentError;

    const verifiedAssessments = (assessments || []) as Assessment[];
    if (!verifiedAssessments.length) {
      return NextResponse.json(
        { success: true, filings: [] },
        { headers: { "Cache-Control": "no-store" } }
      );
    }

    const queueIds = [...new Set(verifiedAssessments.map(x => x.queue_id))];
    const evidenceIds = [
      ...new Set(verifiedAssessments.flatMap(x =>
        Array.isArray(x.evidence_ids) ? x.evidence_ids : []
      )),
    ];

    if (!evidenceIds.length) {
      return NextResponse.json(
        { success: true, filings: [] },
        { headers: { "Cache-Control": "no-store" } }
      );
    }

    const [queueResult, evidenceResult] = await Promise.all([
      supabaseAdmin
        .from("ipo_import_queue")
        .select("id, company_name, ipo_type, drhp_filed_date, detected_status")
        .in("id", queueIds)
        .eq("source_name", "SEBI"),
      supabaseAdmin
        .from("ipo_source_evidence")
        .select(
          "id, queue_id, source_url, document_type, document_classification_status, issuer_identity_status, validation_status, is_official_source"
        )
        .in("id", evidenceIds)
        .eq("is_official_source", true)
        .eq("document_classification_status", "verified")
        .eq("issuer_identity_status", "verified")
        .eq("validation_status", "valid"),
    ]);

    if (queueResult.error) throw queueResult.error;
    if (evidenceResult.error) throw evidenceResult.error;

    const queues = (queueResult.data || []) as Queue[];
    const evidence = (evidenceResult.data || []) as Evidence[];
    const queueMap = new Map(queues.map(x => [x.id, x]));
    const evidenceMap = new Map(evidence.map(x => [x.id, x]));

    const output = new Map<string, {
      company_name: string;
      ipo_type: string | null;
      lifecycle_stage: string;
      stage_label: string;
      effective_date: string | null;
      source_url: string;
      status_label: string;
      queue_id: string;
    }>();

    for (const assessment of verifiedAssessments) {
      const queue = queueMap.get(assessment.queue_id);
      if (!queue) continue;

      const stageLabel = publicStage(assessment.lifecycle_stage);
      if (!stageLabel) continue;

      const validEvidence = assessment.evidence_ids
        .map(id => evidenceMap.get(id))
        .filter((x): x is Evidence => Boolean(x))
        .filter(x => x.queue_id === queue.id);

      if (!validEvidence.length) continue;

      const matchingEvidence = validEvidence.find(x => {
        if (!x.source_url) return false;
        if (assessment.lifecycle_stage === "drhp_filed")
          return x.document_type === "drhp";
        if (assessment.lifecycle_stage === "udrhp_filed")
          return x.document_type === "udrhp_i";
        if (assessment.lifecycle_stage === "rhp_filed")
          return x.document_type === "rhp";
        return false;
      });

      if (!matchingEvidence?.source_url) continue;

      const key = normalizeName(queue.company_name);
      if (!key) continue;

      const current = output.get(key);
      const priority = (stage: string) =>
        stage === "rhp_filed" ? 3 :
        stage === "udrhp_filed" ? 2 :
        stage === "drhp_filed" ? 1 : 0;

      if (current && priority(current.lifecycle_stage) >= priority(assessment.lifecycle_stage))
        continue;

      output.set(key, {
        company_name: queue.company_name,
        ipo_type: queue.ipo_type,
        lifecycle_stage: assessment.lifecycle_stage,
        stage_label: stageLabel,
        effective_date:
          assessment.effective_date || queue.drhp_filed_date || null,
        source_url: matchingEvidence.source_url,
        status_label:
          assessment.lifecycle_stage === "rhp_filed" &&
          !assessment.effective_date
            ? "RHP Filed – Dates Awaited"
            : stageLabel,
        queue_id: queue.id,
      });
    }

    const filings = [...output.values()].sort((a, b) => {
      const da = a.effective_date || "";
      const db = b.effective_date || "";
      return db.localeCompare(da);
    });

    return NextResponse.json(
      { success: true, filings },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    console.error("Public SEBI lifecycle API error:", error);
    return NextResponse.json(
      { success: false, error: "Verified SEBI lifecycle data could not be loaded." },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
