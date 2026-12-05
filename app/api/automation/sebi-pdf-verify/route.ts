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
const MAX_ATTEMPTS = 3;

type VerificationMode = "pending" | "failed" | "stale";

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

function getAttemptCount(payload: Record<string, unknown>): number {
  const value = Number(payload.pdf_verification_attempts ?? 0);

  if (!Number.isFinite(value) || value < 0) {
    return 0;
  }

  return Math.floor(value);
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

async function loadBatch(staleBefore: string) {
  const selectedColumns =
    "id, source_name, source_url, external_id, company_name, ipo_type, drhp_filed_date, detected_status, raw_payload, content_hash, review_status";

  // Priority 1: New pending records.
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

  if (pendingRows?.length) {
    return {
      queue: pendingRows as QueueRecord[],
      mode: "pending" as VerificationMode,
    };
  }

  // Priority 2: Retry failed records below the attempt limit.
  const { data: failedRows, error: failedError } =
    await supabaseAdmin
      .from("ipo_import_queue")
      .select(selectedColumns)
      .eq("source_name", "SEBI")
      .eq("review_status", "pending")
      .filter(
        "raw_payload->>pdf_verification_status",
        "eq",
        "failed"
      )
      .order("created_at", { ascending: true })
      .limit(50);

  if (failedError) {
    throw new Error(
      `Unable to load failed SEBI records: ${failedError.message}`
    );
  }

  const retryableRows = (failedRows || [])
    .filter((row) => {
      const payload = getPayload(row.raw_payload);
      return getAttemptCount(payload) < MAX_ATTEMPTS;
    })
    .slice(0, BATCH_SIZE) as QueueRecord[];

  if (retryableRows.length) {
    return {
      queue: retryableRows,
      mode: "failed" as VerificationMode,
    };
  }

  // Priority 3: Recover records left in processing after a timeout.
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
      .limit(50);

  if (staleError) {
    throw new Error(
      `Unable to load stale SEBI records: ${staleError.message}`
    );
  }

  const recoverableRows = (staleRows || [])
    .filter((row) => {
      const payload = getPayload(row.raw_payload);
      return getAttemptCount(payload) < MAX_ATTEMPTS;
    })
    .slice(0, BATCH_SIZE) as QueueRecord[];

  if (recoverableRows.length) {
    return {
      queue: recoverableRows,
      mode: "stale" as VerificationMode,
    };
  }

  return {
    queue: [] as QueueRecord[],
    mode: "pending" as VerificationMode,
  };
}

async function runVerification() {
  try {
    const staleBefore = new Date(
      Date.now() - STALE_PROCESSING_MINUTES * 60 * 1000
    ).toISOString();

    const { queue, mode } = await loadBatch(staleBefore);

    if (!queue.length) {
      return json({
        success: true,
        status: "nothing_pending",
        processed: 0,
        message:
          "No pending, retryable or stale SEBI PDF verification records were found.",
        batchSize: BATCH_SIZE,
        maxAttempts: MAX_ATTEMPTS,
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
      attempts: number;
      pdfFound: boolean;
      issuerMatched: boolean;
      documentType: string | null;
      ipoType: string | null;
    }> = [];

    for (const item of queue) {
      const oldPayload = getPayload(item.raw_payload);
      const previousAttempts = getAttemptCount(oldPayload);
      const attemptNumber = previousAttempts + 1;
      const startedAt = new Date().toISOString();

      // Claim the record and increment attempts exactly once.
      let claimQuery = supabaseAdmin
        .from("ipo_import_queue")
        .update({
          raw_payload: {
            ...oldPayload,
            pdf_verification_status: "processing",
            pdf_verification_started_at: startedAt,
            pdf_verification_attempts: attemptNumber,
            pdf_verification_last_attempt_at: startedAt,
          },
        })
        .eq("id", item.id)
        .eq("review_status", "pending");

      if (mode === "stale") {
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
          mode
        );
      }

      // Protect against another worker claiming the same record.
      claimQuery = claimQuery.filter(
        "raw_payload->>pdf_verification_attempts",
        "eq",
        String(previousAttempts)
      );

      const { data: claimed, error: claimError } = await claimQuery
        .select("id")
        .maybeSingle();

      if (claimError) {
        failed++;

        results.push({
          company: item.company_name,
          status: "unable_to_claim_record",
          attempts: previousAttempts,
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
          attempts: previousAttempts,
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

        // Save PDF evidence only when issuer identity matches.
        if (result.pdfUrl && result.issuerMatch) {
          updated = await savePdfEvidence(item, result);
          classificationsUpdated += updated;
        }

        const completedPayload = {
          ...oldPayload,
          pdf_verification_status: "completed",
          pdf_verification_started_at: startedAt,
          pdf_verification_completed_at: new Date().toISOString(),
          pdf_verification_attempts: attemptNumber,
          pdf_verification_last_attempt_at: startedAt,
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

        const { data: finished, error: finishError } =
          await supabaseAdmin
            .from("ipo_import_queue")
            .update({
              raw_payload: completedPayload,
            })
            .eq("id", item.id)
            .eq("review_status", "pending")
            .filter(
              "raw_payload->>pdf_verification_status",
              "eq",
              "processing"
            )
            .select("id")
            .maybeSingle();

        if (finishError) {
          throw new Error(
            `Unable to save verification result: ${finishError.message}`
          );
        }

        if (!finished) {
          throw new Error(
            "Verification result was not saved because the record changed during processing."
          );
        }

        processed++;

        results.push({
          company: item.company_name,
          status: result.status,
          attempts: attemptNumber,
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

        const failureStatus =
          attemptNumber >= MAX_ATTEMPTS
            ? "needs_review"
            : "failed";

        const failurePayload = {
          ...oldPayload,
          pdf_verification_status: failureStatus,
          pdf_verification_started_at: startedAt,
          pdf_verification_failed_at: new Date().toISOString(),
          pdf_verification_attempts: attemptNumber,
          pdf_verification_last_attempt_at: startedAt,
          pdf_verification_error: message.slice(0, 300),
        };

        const { error: failureUpdateError } =
          await supabaseAdmin
            .from("ipo_import_queue")
            .update({
              raw_payload: failurePayload,
            })
            .eq("id", item.id)
            .eq("review_status", "pending")
            .filter(
              "raw_payload->>pdf_verification_status",
              "eq",
              "processing"
            );

        if (failureUpdateError) {
          console.error(
            "Unable to save PDF failure status:",
            failureUpdateError.message
          );
        }

        results.push({
          company: item.company_name,
          status: failureStatus,
          attempts: attemptNumber,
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
      status: failed ? "partial_success" : "completed",
      batchSize: BATCH_SIZE,
      selected: queue.length,
      processed,
      pdfFound,
      issuerMatched,
      classificationsUpdated,
      failed,
      skipped,
      verificationMode: mode,
      maxAttempts: MAX_ATTEMPTS,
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
