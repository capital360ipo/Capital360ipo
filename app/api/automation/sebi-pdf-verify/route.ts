import "server-only";

import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { requireApiRole } from "@/lib/require-api-role";
import {
  savePdfEvidence,
  verifySebiFiling,
} from "@/lib/sebi-ipo-automation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const BATCH_SIZE = 1;
const STALE_PROCESSING_MINUTES = 10;

function json(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store, no-cache, must-revalidate",
    },
  });
}

type QueueRecord = {
  id: string;
  source_name: string;
  source_url: string;
  external_id: string | null;
  company_name: string;
  ipo_type: string | null;
  drhp_filed_date: string | null;
  detected_status: string | null;
  raw_payload: unknown;
  content_hash: string;
  review_status: string;
};

function getPayload(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }

  return {};
}

async function logResult(
  status: "success" | "failed",
  message: string
) {
  try {
    const { error } = await supabaseAdmin
      .from("automation_logs")
      .insert({
        task_name: "SEBI PDF Verification",
        status,
        message: message.slice(0, 500),
      });

    if (error) {
      console.error("PDF verification log failed:", error.message);
    }
  } catch (error) {
    console.error("PDF verification logging exception:", error);
  }
}

async function runVerification() {
  try {
    const staleBefore = new Date(
      Date.now() - STALE_PROCESSING_MINUTES * 60 * 1000
    ).toISOString();

    const selectedColumns =
      "id, source_name, source_url, external_id, company_name, ipo_type, drhp_filed_date, detected_status, raw_payload, content_hash, review_status";

    // First priority: records waiting for verification.
    const { data: pendingRows, error: pendingError } =
      await supabaseAdmin
        .from("ipo_import_queue")
        .select(selectedColumns)
        .eq("source_name", "SEBI")
        .eq("review_status", "pending")
        .filter(
          "raw_payload->>pdf_verification_status",
          "eq",
          "pending"
        )
        .order("created_at", { ascending: true })
        .limit(BATCH_SIZE);

    if (pendingError) {
      throw new Error(
        `Unable to load pending SEBI records: ${pendingError.message}`
      );
    }

    let queue = (pendingRows || []) as QueueRecord[];
    let recoveringStaleRecord = false;

    // Recover a record left in processing after a server timeout.
    if (!queue.length) {
      const { data: staleRows, error: staleError } =
        await supabaseAdmin
          .from("ipo_import_queue")
          .select(selectedColumns)
          .eq("source_name", "SEBI")
          .eq("review_status", "pending")
          .filter(
            "raw_payload->>pdf_verification_status",
            "eq",
            "processing"
          )
          .filter(
            "raw_payload->>pdf_verification_started_at",
            "lt",
            staleBefore
          )
          .order("created_at", { ascending: true })
          .limit(BATCH_SIZE);

      if (staleError) {
        throw new Error(
          `Unable to load stale SEBI records: ${staleError.message}`
        );
      }

      queue = (staleRows || []) as QueueRecord[];
      recoveringStaleRecord = queue.length > 0;
    }

    if (!queue.length) {
      return json({
        success: true,
        status: "nothing_pending",
        processed: 0,
        message: "No pending or stale SEBI PDF verification records were found.",
        batchSize: BATCH_SIZE,
      });
    }

    let processed = 0;
    let pdfFound = 0;
    let issuerMatched = 0;
    let classificationsUpdated = 0;
    let failed = 0;
    let skipped = 0;

    const results: Array<{
      company: string;
      status: string;
      pdfFound: boolean;
      issuerMatched: boolean;
      documentType: string | null;
      ipoType: string | null;
    }> = [];

    for (const item of queue) {
      const oldPayload = getPayload(item.raw_payload);
      const startedAt = new Date().toISOString();

      // Claim the record conditionally to prevent parallel processing.
      let claimQuery = supabaseAdmin
        .from("ipo_import_queue")
        .update({
          raw_payload: {
            ...oldPayload,
            pdf_verification_status: "processing",
            pdf_verification_started_at: startedAt,
          },
        })
        .eq("id", item.id)
        .eq("review_status", "pending");

      if (recoveringStaleRecord) {
        claimQuery = claimQuery
          .filter(
            "raw_payload->>pdf_verification_status",
            "eq",
            "processing"
          )
          .filter(
            "raw_payload->>pdf_verification_started_at",
            "lt",
            staleBefore
          );
      } else {
        claimQuery = claimQuery.filter(
          "raw_payload->>pdf_verification_status",
          "eq",
          "pending"
        );
      }

      const { data: claimed, error: claimError } = await claimQuery
        .select("id")
        .maybeSingle();

      if (claimError) {
        failed++;

        results.push({
          company: item.company_name,
          status: "unable_to_claim_record",
          pdfFound: false,
          issuerMatched: false,
          documentType: null,
          ipoType: null,
        });

        continue;
      }

      if (!claimed) {
        skipped++;

        results.push({
          company: item.company_name,
          status: "already_claimed_or_updated",
          pdfFound: false,
          issuerMatched: false,
          documentType: null,
          ipoType: null,
        });

        continue;
      }

      try {
        const result = await verifySebiFiling(
          item.source_url,
          item.company_name
        );

        if (result.pdfUrl) {
          pdfFound++;
        }

        if (result.issuerMatch) {
          issuerMatched++;
        }

        let updated = 0;

        // Save PDF evidence only when the issuer identity matches.
        if (result.pdfUrl && result.issuerMatch) {
          updated = await savePdfEvidence(item, result);
          classificationsUpdated += updated;
        }

        const completedPayload = {
          ...oldPayload,
          pdf_verification_status: "completed",
          pdf_verification_started_at: startedAt,
          pdf_verification_completed_at: new Date().toISOString(),
          pdf_verification_result: {
            status: result.status,
            pdf_url: result.pdfUrl,
            pdf_sha256: result.pdfHash,
            issuer_match: result.issuerMatch,
            document_type: result.documentType,
            underlying_document_type:
              result.underlyingDocumentType,
            document_classification_status:
              result.documentClassificationStatus,
            issuer_identity_status: result.issuerIdentityStatus,
            validation_status: result.validationStatus,
            detected_ipo_type: result.ipoType,
            signals: result.signals,
          },
        };

        const { error: finishError } = await supabaseAdmin
          .from("ipo_import_queue")
          .update({
            raw_payload: completedPayload,
          })
          .eq("id", item.id)
          .eq("review_status", "pending");

        if (finishError) {
          throw new Error(
            `Unable to save verification result: ${finishError.message}`
          );
        }

        processed++;

        results.push({
          company: item.company_name,
          status: result.status,
          pdfFound: Boolean(result.pdfUrl),
          issuerMatched: result.issuerMatch,
          documentType: result.documentType,
          ipoType: result.ipoType,
        });
      } catch (error) {
        failed++;

        const message =
          error instanceof Error
            ? error.message
            : "Unknown verification error";

        console.error(
          "SEBI PDF verification item failed:",
          item.company_name,
          message
        );

        const { error: failureUpdateError } = await supabaseAdmin
          .from("ipo_import_queue")
          .update({
            raw_payload: {
              ...oldPayload,
              pdf_verification_status: "failed",
              pdf_verification_started_at: startedAt,
              pdf_verification_failed_at: new Date().toISOString(),
              pdf_verification_error: message.slice(0, 300),
            },
          })
          .eq("id", item.id)
          .eq("review_status", "pending");

        if (failureUpdateError) {
          console.error(
            "Unable to save PDF failure status:",
            failureUpdateError.message
          );
        }

        results.push({
          company: item.company_name,
          status: "verification_failed",
          pdfFound: false,
          issuerMatched: false,
          documentType: null,
          ipoType: null,
        });
      }
    }

    const message =
      `Processed ${processed}; PDF found ${pdfFound}; ` +
      `issuer matched ${issuerMatched}; evidence updated ${classificationsUpdated}; ` +
      `failed ${failed}; skipped ${skipped}.`;

    await logResult(failed ? "failed" : "success", message);

    return json({
      success: true,
      status: failed
        ? "partial_success"
        : "completed",
      batchSize: BATCH_SIZE,
      selected: queue.length,
      processed,
      pdfFound,
      issuerMatched,
      classificationsUpdated,
      failed,
      skipped,
      recoveringStaleRecord,
      results,
      message,
      moreBatchesMayRemain: queue.length === BATCH_SIZE,
      automaticPublication: false,
      automaticLinking: false,
    });
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Unknown PDF verification error";

    console.error("SEBI PDF verification batch failed:", message);

    await logResult("failed", message);

    return json(
      {
        success: false,
        status: "failed",
        error: message,
      },
      502
    );
  }
}

export async function POST(request: NextRequest) {
  const origin = request.headers.get("origin");

  if (!origin || origin !== request.nextUrl.origin) {
    return json(
      { success: false, error: "Invalid request origin." },
      403
    );
  }

  try {
    const auth = await requireApiRole(["owner", "admin"]);

    if (!auth.authorized) {
      return auth.response;
    }

    return await runVerification();
  } catch (error) {
    console.error("PDF verification authorization failed:", error);

    return json(
      {
        success: false,
        error: "Unable to authorize PDF verification.",
      },
      500
    );
  }
}

export async function GET(request: NextRequest) {
  const secret = process.env.CRON_SECRET;

  if (
    !secret ||
    request.headers.get("authorization") !== `Bearer ${secret}`
  ) {
    return json(
      { success: false, error: "Unauthorized cron request." },
      401
    );
  }

  return runVerification();
}
