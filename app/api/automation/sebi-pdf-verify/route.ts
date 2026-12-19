import "server-only";

import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { requireApiRole } from "@/lib/require-api-role";
import {
  savePdfEvidence,
  verifyKnownSebiPdf,
  verifySebiFiling,
  type PdfResult,
} from "@/lib/sebi-ipo-automation";
import {
  verifyNseIpoBoardType,
  type NseBoardVerification,
} from "@/lib/nse-ipo-board-verification";
import type { PdfLinkDiagnostics } from "@/lib/sebi-pdf-links";
import { resolveWithKnownPdfFallback } from "@/lib/sebi-pdf-fallback";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const BATCH_SIZE = 1;
const STALE_PROCESSING_MINUTES = 10;
const MAX_ATTEMPTS = 3;
const MAX_KNOWN_PDF_CANDIDATES = 5;

type VerificationMode = "pending" | "failed" | "stale" | "reverify";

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

function json(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store, no-cache, must-revalidate",
    },
  });
}

function getPayload(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function getAttemptCount(payload: Record<string, unknown>): number {
  const value = Number(payload.pdf_verification_attempts ?? 0);

  if (!Number.isFinite(value) || value < 0) return 0;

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

function isFullyVerified(result: {
  issuerMatch: boolean;
  documentClassificationStatus: string;
  issuerIdentityStatus: string;
  validationStatus: string;
}): boolean {
  return (
    result.issuerMatch === true &&
    result.documentClassificationStatus === "verified" &&
    result.issuerIdentityStatus === "verified" &&
    result.validationStatus === "valid"
  );
}

function isRetryableResult(status: string): boolean {
  if (
    status === "pdf_not_found" ||
    status === "pdf_fetch_failed" ||
    status === "pdf_candidate_scan_incomplete" ||
    status === "pdf_text_empty"
  ) {
    return true;
  }

  if (status.startsWith("detail_page_http_")) {
    const code = Number(status.replace("detail_page_http_", ""));
    return code === 429 || (code >= 500 && code <= 599);
  }

  return false;
}

function getNseEvidence(
  result: NseBoardVerification,
  ipoTypeApplied: boolean
): Record<string, unknown> {
  return {
    source_name: "NSE",
    source_url: result.sourceUrl,
    status: result.status,
    ipo_type: result.ipoType,
    company_name: result.companyName,
    issue_type: result.issueType,
    type_of_board: result.typeOfBoard,
    verified_at: result.verifiedAt,
    message: result.message,
    ipo_type_applied: ipoTypeApplied,
  };
}

/**
 * Finds only previously recorded official SEBI PDFs belonging
 * to this exact queue record and re-downloads/re-verifies them.
 *
 * Existing database classification is not trusted as proof.
 */
async function verifyPreviouslyRecordedPdf(
  item: QueueRecord
): Promise<PdfResult | null> {
  try {
    const { data, error } = await supabaseAdmin
      .from("ipo_source_evidence")
      .select("source_url, observed_at")
      .eq("queue_id", item.id)
      .eq("source_name", "SEBI")
      .eq("evidence_type", "drhp_document")
      .eq("is_official_source", true)
      .eq("issuer_identity_status", "verified")
      .order("observed_at", { ascending: false })
      .limit(MAX_KNOWN_PDF_CANDIDATES);

    if (error) {
      console.error(
        "Unable to load previously recorded SEBI PDFs:",
        item.company_name,
        error.message
      );
      return null;
    }

    const urls = [
      ...new Set(
        (data || [])
          .map(row => row.source_url)
          .filter(
            (value): value is string =>
              typeof value === "string" && value.length > 0
          )
      ),
    ];

    if (!urls.length) {
      return null;
    }

    for (const pdfUrl of urls) {
      const result = await verifyKnownSebiPdf(
        pdfUrl,
        item.company_name
      );

      if (result.pdfUrl && result.issuerMatch) {
        return {
          ...result,
          signals: [
            "RECOVERED_FROM_EXISTING_QUEUE_EVIDENCE",
            ...result.signals,
          ],
        };
      }

      console.warn(
        "Previously recorded SEBI PDF did not pass re-verification:",
        item.company_name,
        result.status
      );
    }

    return null;
  } catch (error) {
    console.error(
      "Previously recorded PDF fallback failed:",
      item.company_name,
      error
    );

    return null;
  }
}

async function promoteExhaustedRows(
  rows: QueueRecord[],
  expectedStatus: "failed" | "processing",
  staleBefore?: string
) {
  for (const row of rows) {
    const payload = getPayload(row.raw_payload);

    if (getAttemptCount(payload) < MAX_ATTEMPTS) continue;

    const updatedPayload = {
      ...payload,
      pdf_verification_status: "needs_review",
      pdf_verification_needs_review_at: new Date().toISOString(),
      pdf_verification_error:
        typeof payload.pdf_verification_error === "string"
          ? payload.pdf_verification_error
          : "Maximum verification attempts reached.",
    };

    let query = supabaseAdmin
      .from("ipo_import_queue")
      .update({ raw_payload: updatedPayload })
      .eq("id", row.id)
      .eq("review_status", "pending")
      .filter(
        "raw_payload->>pdf_verification_status",
        "eq",
        expectedStatus
      );

    if (expectedStatus === "processing" && staleBefore) {
      query = query.filter(
        "raw_payload->>pdf_verification_started_at",
        "lt",
        staleBefore
      );
    }

    const { error } = await query;

    if (error) {
      console.error(
        "Unable to promote exhausted PDF record:",
        row.company_name,
        error.message
      );
    }
  }
}

async function loadBatch(
  staleBefore: string,
  reverifyIds?: string[]
) {
  const selectedColumns =
    "id, source_name, source_url, external_id, company_name, ipo_type, drhp_filed_date, detected_status, raw_payload, content_hash, review_status";

  if (reverifyIds?.length) {
    const { data, error } = await supabaseAdmin
      .from("ipo_import_queue")
      .select(selectedColumns)
      .eq("source_name", "SEBI")
      .eq("review_status", "pending")
      .filter(
        "raw_payload->>pdf_verification_status",
        "eq",
        "needs_review"
      )
      .in("id", reverifyIds)
      .order("created_at", { ascending: true });

    if (error) {
      throw new Error(
        `Unable to load selected re-verification records: ${error.message}`
      );
    }

    const eligibleRows = ((data || []) as QueueRecord[])
      .filter((row) => {
        return getAttemptCount(getPayload(row.raw_payload)) < MAX_ATTEMPTS;
      })
      .slice(0, BATCH_SIZE);

    return {
      queue: eligibleRows,
      mode: "reverify" as VerificationMode,
    };
  }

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
      .limit(100);

  if (failedError) {
    throw new Error(
      `Unable to load failed SEBI records: ${failedError.message}`
    );
  }

  const failedRecords = (failedRows || []) as QueueRecord[];

  await promoteExhaustedRows(failedRecords, "failed");

  const retryableRows = failedRecords
    .filter((row) => {
      return getAttemptCount(getPayload(row.raw_payload)) < MAX_ATTEMPTS;
    })
    .slice(0, BATCH_SIZE);

  if (retryableRows.length) {
    return {
      queue: retryableRows,
      mode: "failed" as VerificationMode,
    };
  }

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
      .limit(100);

  if (staleError) {
    throw new Error(
      `Unable to load stale SEBI records: ${staleError.message}`
    );
  }

  const staleRecords = (staleRows || []) as QueueRecord[];

  await promoteExhaustedRows(
    staleRecords,
    "processing",
    staleBefore
  );

  const recoverableRows = staleRecords
    .filter((row) => {
      return getAttemptCount(getPayload(row.raw_payload)) < MAX_ATTEMPTS;
    })
    .slice(0, BATCH_SIZE);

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

async function runVerification(reverifyIds?: string[]) {
  try {
    const staleBefore = new Date(
      Date.now() - STALE_PROCESSING_MINUTES * 60 * 1000
    ).toISOString();

    const { queue, mode } = await loadBatch(
      staleBefore,
      reverifyIds
    );

    if (!queue.length) {
      return json({
        success: true,
        status: "nothing_pending",
        processed: 0,
        message: reverifyIds?.length
          ? "No eligible selected needs_review records found. Check their status and attempt count."
          : "No pending, retryable or stale SEBI PDF verification records were found.",
        batchSize: BATCH_SIZE,
        maxAttempts: MAX_ATTEMPTS,
        verificationMode: mode,
        automaticPublication: false,
        automaticLinking: false,
      });
    }

    let processed = 0;
    let pdfFound = 0;
    let issuerMatched = 0;
    let classificationsUpdated = 0;
    let verified = 0;
    let needsReview = 0;
    let retryScheduled = 0;
    let failed = 0;
    let skipped = 0;
    let knownPdfFallbackUsed = 0;

    let nseBoardFallbackUsed = 0;
    let nseBoardVerified = 0;
    let nseBoardTypeApplied = 0;

    const results: Array<{
      company: string;
      status: string;
      verifierStatus: string | null;
      attempts: number;
      pdfFound: boolean;
      issuerMatched: boolean;
      documentType: string | null;
      underlyingDocumentType: string | null;
      ipoType: string | null;
      knownPdfFallbackUsed: boolean;
      pdfLinkDiagnostics: PdfLinkDiagnostics | null;
      nseBoardFallbackUsed: boolean;
      nseBoardStatus: string | null;
      nseBoardIpoType: string | null;
      nseBoardTypeApplied: boolean;
    }> = [];

    for (const item of queue) {
      const oldPayload = getPayload(item.raw_payload);
      const previousAttempts = getAttemptCount(oldPayload);
      const attemptNumber = previousAttempts + 1;
      const startedAt = new Date().toISOString();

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
          mode === "reverify" ? "needs_review" : mode
        );
      }

      const { data: claimed, error: claimError } =
        await claimQuery.select("id").maybeSingle();

      if (claimError) {
        failed++;
        results.push({
          company: item.company_name,
          status: "unable_to_claim_record",
          verifierStatus: null,
          attempts: previousAttempts,
          pdfFound: false,
          issuerMatched: false,
          documentType: null,
          underlyingDocumentType: null,
          ipoType: null,
          knownPdfFallbackUsed: false,
          pdfLinkDiagnostics: null,
          nseBoardFallbackUsed: false,
          nseBoardStatus: null,
          nseBoardIpoType: null,
          nseBoardTypeApplied: false,
        });
        continue;
      }

      if (!claimed) {
        skipped++;
        results.push({
          company: item.company_name,
          status: "already_claimed_or_updated",
          verifierStatus: null,
          attempts: previousAttempts,
          pdfFound: false,
          issuerMatched: false,
          documentType: null,
          underlyingDocumentType: null,
          ipoType: null,
          knownPdfFallbackUsed: false,
          pdfLinkDiagnostics: null,
          nseBoardFallbackUsed: false,
          nseBoardStatus: null,
          nseBoardIpoType: null,
          nseBoardTypeApplied: false,
        });
        continue;
      }

      try {
        const parserResult = await verifySebiFiling(
          item.source_url,
          item.company_name
        );

        // Same fallback rules as before; the detail-page parser
        // diagnostics are kept even if the known-PDF fallback replaces the
        // result. Counts only, no URLs.
        const {
          result,
          fallbackUsed,
          parserLinkDiagnostics,
        } = await resolveWithKnownPdfFallback(parserResult, () =>
          verifyPreviouslyRecordedPdf(item)
        );

        if (fallbackUsed) knownPdfFallbackUsed++;

        if (result.pdfUrl) pdfFound++;
        if (result.issuerMatch) issuerMatched++;

        let updated = 0;

        if (result.pdfUrl && result.issuerMatch) {
          updated = await savePdfEvidence(item, result);
          classificationsUpdated += updated;
        }

        const fullyVerified = isFullyVerified(result);
        const retryable = isRetryableResult(result.status);

        /*
         * NSE fallback:
         * It is deliberately separate from SEBI PDF classification.
         * NSE is consulted only after all SEBI PDF checks pass,
         * and only when both SEBI and the queue have no IPO type.
         */
        let nseBoardResult: NseBoardVerification | null = null;
        let nseFallbackUsed = false;
        let nseTypeApplied = false;

        if (
          fullyVerified &&
          result.ipoType === null &&
          item.ipo_type === null
        ) {
          nseFallbackUsed = true;
          nseBoardFallbackUsed++;

          try {
            nseBoardResult = await verifyNseIpoBoardType(
              item.company_name
            );
          } catch (nseError) {
            console.error(
              "NSE board verification exception:",
              item.company_name,
              nseError
            );

            // NSE failure must not invalidate a fully verified SEBI PDF.
            nseBoardResult = null;
          }

          if (
            nseBoardResult?.status === "verified" &&
            (nseBoardResult.ipoType === "SME" ||
              nseBoardResult.ipoType === "Mainboard")
          ) {
            nseBoardVerified++;
          }
        }

        let finalStatus: "verified" | "needs_review" | "failed";

        if (fullyVerified) {
          finalStatus = "verified";
        } else if (retryable && attemptNumber < MAX_ATTEMPTS) {
          finalStatus = "failed";
        } else {
          finalStatus = "needs_review";
        }

        const finishedAt = new Date().toISOString();

        const resultPayload: Record<string, unknown> = {
          status: result.status,
          pdf_url: result.pdfUrl,
          pdf_sha256: result.pdfHash,
          issuer_match: result.issuerMatch,
          document_type: result.documentType,
          underlying_document_type: result.underlyingDocumentType,
          document_classification_status:
            result.documentClassificationStatus,
          issuer_identity_status: result.issuerIdentityStatus,
          validation_status: result.validationStatus,
          detected_ipo_type: result.ipoType,
          signals: result.signals,
          known_pdf_fallback_used: fallbackUsed,
          pdf_link_diagnostics: parserLinkDiagnostics,
          nse_board_fallback_used: nseFallbackUsed,
          nse_board_verification_status:
            nseBoardResult?.status ?? null,
          nse_board_detected_ipo_type:
            nseBoardResult?.ipoType ?? null,
          nse_board_type_applied: false,
        };

        const finalPayload: Record<string, unknown> = {
          ...oldPayload,
          pdf_verification_status: finalStatus,
          pdf_verification_started_at: startedAt,
          pdf_verification_attempts: attemptNumber,
          pdf_verification_last_attempt_at: startedAt,
          pdf_verification_result: resultPayload,
        };

        if (nseBoardResult) {
          finalPayload.board_type_verification = getNseEvidence(
            nseBoardResult,
            false
          );
        }

        if (finalStatus === "verified") {
          finalPayload.pdf_verification_completed_at = finishedAt;
          finalPayload.pdf_verification_verified_at = finishedAt;
          delete finalPayload.pdf_verification_error;
          delete finalPayload.pdf_verification_retryable;
        } else if (finalStatus === "failed") {
          finalPayload.pdf_verification_retryable = true;
          finalPayload.pdf_verification_error =
            `Retryable verification result: ${result.status}`;
          retryScheduled++;
        } else {
          finalPayload.pdf_verification_needs_review_at = finishedAt;
          finalPayload.pdf_verification_retryable = false;
          finalPayload.pdf_verification_error =
            `Manual review required: ${result.status}`;
        }

        const { data: finished, error: finishError } =
          await supabaseAdmin
            .from("ipo_import_queue")
            .update({ raw_payload: finalPayload })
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

        /*
         * Apply NSE board type separately using a guarded update.
         * Existing non-null ipo_type is never overwritten.
         */
        if (
          fullyVerified &&
          nseBoardResult?.status === "verified" &&
          (nseBoardResult.ipoType === "SME" ||
            nseBoardResult.ipoType === "Mainboard") &&
          item.ipo_type === null
        ) {
          const { data: typeUpdate, error: typeUpdateError } =
            await supabaseAdmin
              .from("ipo_import_queue")
              .update({
                ipo_type: nseBoardResult.ipoType,
              })
              .eq("id", item.id)
              .eq("review_status", "pending")
              .is("ipo_type", null)
              .select("id")
              .maybeSingle();

          if (typeUpdateError) {
            console.error(
              "Unable to apply verified NSE board type:",
              item.company_name,
              typeUpdateError.message
            );
          } else if (typeUpdate) {
            nseTypeApplied = true;
            nseBoardTypeApplied++;
          }

          /*
           * Record whether the guarded update actually changed the row.
           * This is metadata only; it does not alter SEBI evidence.
           */
          if (nseBoardResult) {
            finalPayload.board_type_verification = getNseEvidence(
              nseBoardResult,
              nseTypeApplied
            );

            const updatedResultPayload = {
              ...resultPayload,
              nse_board_type_applied: nseTypeApplied,
            };

            finalPayload.pdf_verification_result =
              updatedResultPayload;

            const { error: metadataUpdateError } =
              await supabaseAdmin
                .from("ipo_import_queue")
                .update({
                  raw_payload: finalPayload,
                })
                .eq("id", item.id)
                .eq("review_status", "pending");

            if (metadataUpdateError) {
              console.error(
                "Unable to save NSE application metadata:",
                item.company_name,
                metadataUpdateError.message
              );
            }
          }
        }

        processed++;

        if (finalStatus === "verified") verified++;
        else if (finalStatus === "needs_review") needsReview++;

        results.push({
          company: item.company_name,
          status: finalStatus,
          verifierStatus: result.status,
          attempts: attemptNumber,
          pdfFound: Boolean(result.pdfUrl),
          issuerMatched: result.issuerMatch,
          documentType: result.documentType,
          underlyingDocumentType: result.underlyingDocumentType,
          ipoType: result.ipoType,
          knownPdfFallbackUsed: fallbackUsed,
          pdfLinkDiagnostics: parserLinkDiagnostics,
          nseBoardFallbackUsed: nseFallbackUsed,
          nseBoardStatus: nseBoardResult?.status ?? null,
          nseBoardIpoType: nseBoardResult?.ipoType ?? null,
          nseBoardTypeApplied: nseTypeApplied,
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

        const failurePayload: Record<string, unknown> = {
          ...oldPayload,
          pdf_verification_status: failureStatus,
          pdf_verification_started_at: startedAt,
          pdf_verification_attempts: attemptNumber,
          pdf_verification_last_attempt_at: startedAt,
          pdf_verification_error: message.slice(0, 300),
          pdf_verification_retryable: failureStatus === "failed",
        };

        if (failureStatus === "needs_review") {
          failurePayload.pdf_verification_needs_review_at =
            new Date().toISOString();
          needsReview++;
        } else {
          retryScheduled++;
        }

        const { error: failureUpdateError } =
          await supabaseAdmin
            .from("ipo_import_queue")
            .update({ raw_payload: failurePayload })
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
          verifierStatus: null,
          attempts: attemptNumber,
          pdfFound: false,
          issuerMatched: false,
          documentType: null,
          underlyingDocumentType: null,
          ipoType: null,
          knownPdfFallbackUsed: false,
          pdfLinkDiagnostics: null,
          nseBoardFallbackUsed: false,
          nseBoardStatus: null,
          nseBoardIpoType: null,
          nseBoardTypeApplied: false,
        });
      }
    }

    const message =
      `Processed ${processed}; verified ${verified}; ` +
      `needs review ${needsReview}; retry scheduled ${retryScheduled}; ` +
      `PDF found ${pdfFound}; issuer matched ${issuerMatched}; ` +
      `evidence updated ${classificationsUpdated}; ` +
      `known PDF fallback used ${knownPdfFallbackUsed}; ` +
      `NSE board checks ${nseBoardFallbackUsed}; ` +
      `NSE board verified ${nseBoardVerified}; ` +
      `NSE ipo_type applied ${nseBoardTypeApplied}; ` +
      `failed ${failed}; skipped ${skipped}.`;

    await logResult(failed ? "failed" : "success", message);

    return json({
      success: true,
      status: failed ? "partial_success" : "completed",
      batchSize: BATCH_SIZE,
      selected: queue.length,
      processed,
      verified,
      needsReview,
      retryScheduled,
      pdfFound,
      issuerMatched,
      classificationsUpdated,
      knownPdfFallbackUsed,
      nseBoardFallbackUsed,
      nseBoardVerified,
      nseBoardTypeApplied,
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
      { success: false, status: "failed", error: message },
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

    const body = await request.json().catch(() => ({}));

    if (body?.mode === "reverify") {
      const ids = body.queueIds;

      if (
        !Array.isArray(ids) ||
        ids.length < 1 ||
        ids.length > 10 ||
        !ids.every(
          (id: unknown) =>
            typeof id === "string" &&
            /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
        )
      ) {
        return json(
          {
            success: false,
            error: "Reverification requires 1 to 10 valid queue IDs.",
          },
          400
        );
      }

      return await runVerification([...new Set(ids)]);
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
