"use client";

import { useState } from "react";

type CollectionResult = {
  success?: boolean;
  status?: string;
  error?: string;
  collection?: {
    detected?: number;
    processed?: number;
    inserted?: number;
    duplicates?: number;
    evidenceInserted?: number;
    evidenceDuplicates?: number;
    queueErrors?: number;
    remainingInListing?: number;
    message?: string;
  };
};

type VerificationResult = {
  success?: boolean;
  status?: string;
  error?: string;
  selected?: number;
  processed?: number;
  pdfFound?: number;
  issuerMatched?: number;
  classificationsUpdated?: number;
  failed?: number;
  skipped?: number;
  recoveringStaleRecord?: boolean;
  moreBatchesMayRemain?: boolean;
  message?: string;
  results?: Array<{
    company: string;
    status: string;
    pdfFound: boolean;
    issuerMatched: boolean;
    documentType: string | null;
    ipoType: string | null;
  }>;
};

function Metric({
  label,
  value,
}: {
  label: string;
  value: number | string;
}) {
  return (
    <div className="rounded-lg border border-slate-800 bg-slate-900 p-3">
      <p className="text-xs text-slate-500">{label}</p>
      <p className="mt-1 text-xl font-bold text-slate-100">{value}</p>
    </div>
  );
}

async function readApiResponse<T>(
  response: Response
): Promise<T> {
  const text = await response.text();

  let data: T;

  try {
    data = JSON.parse(text) as T;
  } catch {
    if (response.status === 504) {
      throw new Error(
        "Server timeout (504). Vercel logs check karein. Record processing mein reh sakta hai."
      );
    }

    if (response.status === 502) {
      throw new Error(
        "Server processing failed (502). Vercel logs check karein."
      );
    }

    throw new Error(
      `Invalid server response (${response.status}). Response JSON format mein nahi hai.`
    );
  }

  if (!response.ok) {
    const errorData = data as { error?: string };

    throw new Error(
      errorData.error || `Request failed with status ${response.status}.`
    );
  }

  return data;
}

function getNetworkError(error: unknown): string {
  if (error instanceof TypeError) {
    return "Network error / Failed to fetch. Internet connection aur Vercel deployment check karein.";
  }

  return error instanceof Error
    ? error.message
    : "Unknown error occurred.";
}

export default function IpoCollectorButton() {
  const [collecting, setCollecting] = useState(false);
  const [verifying, setVerifying] = useState(false);

  const [collection, setCollection] =
    useState<CollectionResult | null>(null);

  const [verification, setVerification] =
    useState<VerificationResult | null>(null);

  async function runCollection() {
    if (collecting || verifying) return;

    setCollecting(true);
    setCollection(null);

    try {
      const response = await fetch("/api/automation/ipo-collect", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
      });

      const data =
        await readApiResponse<CollectionResult>(response);

      if (!data.success) {
        throw new Error(data.error || "SEBI collection failed.");
      }

      setCollection(data);
    } catch (error) {
      setCollection({
        success: false,
        error: getNetworkError(error),
      });
    } finally {
      setCollecting(false);
    }
  }

  async function runPdfVerification() {
    if (collecting || verifying) return;

    setVerifying(true);
    setVerification(null);

    try {
      const response = await fetch(
        "/api/automation/sebi-pdf-verify",
        {
          method: "POST",
          credentials: "same-origin",
          cache: "no-store",
        }
      );

      const data =
        await readApiResponse<VerificationResult>(response);

      if (!data.success) {
        throw new Error(
          data.error || "PDF verification failed."
        );
      }

      setVerification(data);
    } catch (error) {
      setVerification({
        success: false,
        error: getNetworkError(error),
      });
    } finally {
      setVerifying(false);
    }
  }

  async function runTargetReverification() {
    if (collecting || verifying) return;

    setVerifying(true);
    setVerification(null);

    const queueIds = [
      "5ab0b46f-462b-46dd-b037-8a5c5cfb5155",
      "3060b892-e07b-40f7-af98-15786a159274",
    ];

    const combined: VerificationResult = {
      success: true,
      status: "reverify_v8_complete",
      selected: 0,
      processed: 0,
      pdfFound: 0,
      issuerMatched: 0,
      classificationsUpdated: 0,
      failed: 0,
      skipped: 0,
      results: [],
    };

    try {
      for (const queueId of queueIds) {
        const response = await fetch(
          "/api/automation/sebi-pdf-verify",
          {
            method: "POST",
            credentials: "same-origin",
            cache: "no-store",
            headers: {
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              mode: "reverify",
              queueIds: [queueId],
            }),
          }
        );

        const data =
          await readApiResponse<VerificationResult>(response);

        if (!data.success) {
          throw new Error(
            data.error || "V8 re-verification failed."
          );
        }

        combined.selected =
          (combined.selected ?? 0) + (data.selected ?? 0);

        combined.processed =
          (combined.processed ?? 0) + (data.processed ?? 0);

        combined.pdfFound =
          (combined.pdfFound ?? 0) + (data.pdfFound ?? 0);

        combined.issuerMatched =
          (combined.issuerMatched ?? 0) +
          (data.issuerMatched ?? 0);

        combined.classificationsUpdated =
          (combined.classificationsUpdated ?? 0) +
          (data.classificationsUpdated ?? 0);

        combined.failed =
          (combined.failed ?? 0) + (data.failed ?? 0);

        combined.skipped =
          (combined.skipped ?? 0) + (data.skipped ?? 0);

        combined.results?.push(...(data.results ?? []));
      }

      combined.message =
        "Hunger Pangs Limited aur GAMP Services Limited ki V8 re-verification requests complete ho gayi hain.";

      setVerification(combined);
    } catch (error) {
      setVerification({
        success: false,
        error: getNetworkError(error),
      });
    } finally {
      setVerifying(false);
    }
  }

  return (
    <section className="mt-6 rounded-2xl border border-emerald-500/30 bg-slate-900 p-6">
      <p className="text-sm font-semibold text-emerald-400">
        SEBI AUTOMATION CONTROL
      </p>

      <h2 className="mt-2 text-xl font-bold text-white">
        SEBI IPO Data Collection
      </h2>

      <p className="mt-2 text-sm text-slate-400">
        Official SEBI filing records are collected first.
        PDF verification runs separately in small batches
        to reduce timeout risk.
      </p>

      <div className="mt-5 flex flex-col gap-3 sm:flex-row">
        <button
          type="button"
          onClick={runCollection}
          disabled={collecting || verifying}
          className="rounded-lg bg-emerald-500 px-5 py-3 text-sm font-bold text-slate-950 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {collecting
            ? "Collecting SEBI Data..."
            : "Run SEBI Collection"}
        </button>

        <button
          type="button"
          onClick={runPdfVerification}
          disabled={collecting || verifying}
          className="rounded-lg bg-blue-500 px-5 py-3 text-sm font-bold text-white disabled:cursor-not-allowed disabled:opacity-50"
        >
          {verifying
            ? "Verifying PDF..."
            : verification?.moreBatchesMayRemain
              ? "Run Next PDF Batch"
              : "Run PDF Verification"}
        </button>

        <button
          type="button"
          onClick={runTargetReverification}
          disabled={collecting || verifying}
          className="rounded-lg bg-amber-500 px-5 py-3 text-sm font-bold text-slate-950 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {verifying
            ? "Re-verifying V8..."
            : "Reverify Hunger Pangs + GAMP (V8)"}
        </button>
      </div>

      {collection && (
        <div className="mt-5 rounded-xl border border-slate-700 bg-slate-950 p-4">
          <h3 className="font-semibold text-emerald-400">
            SEBI Collection Result
          </h3>

          {collection.error ? (
            <p className="mt-3 break-words text-sm text-red-400">
              {collection.error}
            </p>
          ) : (
            <>
              <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
                <Metric label="Detected" value={collection.collection?.detected ?? 0} />
                <Metric label="Processed" value={collection.collection?.processed ?? 0} />
                <Metric label="Inserted" value={collection.collection?.inserted ?? 0} />
                <Metric label="Duplicates" value={collection.collection?.duplicates ?? 0} />
                <Metric label="Evidence Inserted" value={collection.collection?.evidenceInserted ?? 0} />
                <Metric label="Evidence Duplicates" value={collection.collection?.evidenceDuplicates ?? 0} />
                <Metric label="Queue Errors" value={collection.collection?.queueErrors ?? 0} />
                <Metric label="Remaining in Listing" value={collection.collection?.remainingInListing ?? 0} />
              </div>

              {collection.collection?.message && (
                <p className="mt-3 rounded-lg bg-slate-900 p-3 text-xs text-slate-300">
                  {collection.collection.message}
                </p>
              )}

              <p className="mt-3 text-xs text-amber-400">
                Collection complete. PDF verification ke liye
                alag button use karein.
              </p>
            </>
          )}
        </div>
      )}

      {verification && (
        <div className="mt-5 rounded-xl border border-slate-700 bg-slate-950 p-4">
          <h3 className="font-semibold text-blue-400">
            PDF Verification Result
          </h3>

          {verification.error ? (
            <p className="mt-3 break-words text-sm text-red-400">
              {verification.error}
            </p>
          ) : (
            <>
              <p className="mt-2 text-xs text-slate-400">
                Status: {verification.status ?? "Unknown"}
              </p>

              {verification.recoveringStaleRecord && (
                <p className="mt-2 text-xs text-amber-400">
                  Previously interrupted processing record
                  recovered.
                </p>
              )}

              <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
                <Metric label="Selected" value={verification.selected ?? 0} />
                <Metric label="Processed" value={verification.processed ?? 0} />
                <Metric label="PDF Found" value={verification.pdfFound ?? 0} />
                <Metric label="Issuer Matched" value={verification.issuerMatched ?? 0} />
                <Metric label="Evidence Updated" value={verification.classificationsUpdated ?? 0} />
                <Metric label="Failed" value={verification.failed ?? 0} />
                <Metric label="Skipped" value={verification.skipped ?? 0} />
              </div>

              {verification.message && (
                <p className="mt-3 rounded-lg bg-slate-900 p-3 text-xs text-slate-300">
                  {verification.message}
                </p>
              )}

              {verification.results?.length ? (
                <div className="mt-4 space-y-3">
                  {verification.results.map((item, index) => (
                    <div
                      key={`${item.company}-${index}`}
                      className="rounded-lg border border-slate-800 bg-slate-900 p-3"
                    >
                      <p className="font-semibold text-slate-100">
                        {item.company}
                      </p>

                      <p className="mt-1 text-xs text-slate-400">
                        Status: {item.status}
                      </p>

                      <p className="text-xs text-slate-400">
                        PDF: {item.pdfFound ? "Found" : "Not found"}
                        {" · "}
                        Issuer: {item.issuerMatched ? "Matched" : "Not matched"}
                      </p>

                      <p className="text-xs text-slate-400">
                        Document: {item.documentType ?? "Unclassified"}
                        {" · "}
                        IPO type: {item.ipoType ?? "Not detected"}
                      </p>
                    </div>
                  ))}
                </div>
              ) : null}

              {verification.moreBatchesMayRemain && (
                <div className="mt-4 rounded-lg border border-amber-500/20 bg-amber-500/5 p-3">
                  <p className="text-sm text-amber-400">
                    Aur pending records ho sakte hain.
                    Agla batch chalane ke liye PDF Verification
                    button dobara click karein.
                  </p>
                </div>
              )}

              {verification.status === "nothing_pending" && (
                <p className="mt-4 text-sm text-emerald-400">
                  Koi pending PDF verification record nahi mila.
                </p>
              )}
            </>
          )}
        </div>
      )}

      <div className="mt-5 rounded-lg border border-amber-500/20 bg-amber-500/5 p-3">
        <p className="font-semibold text-amber-400">
          Automation Safety
        </p>

        <p className="mt-2 text-xs text-slate-300">
          PDF classification is automated, but it is not a
          complete legal verification. Automatic candidate
          linking and IPO publication remain disabled.
          All collected records remain pending review.
        </p>
      </div>
    </section>
  );
}
