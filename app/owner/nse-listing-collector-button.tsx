"use client";

import { useState } from "react";

type Result = {
  success?: boolean;
  source?: string;
  message?: string;
  error?: string;
  collection?: {
    success?: boolean;
    mode?: string;
    message?: string;
    detected?: number;
    matched?: number;
    unmatched?: number;
    ambiguous?: number;
    preview?: Array<{
      listingDate: string;
      companyName: string;
      symbol: string;
      isin: string;
      ipoType: string;
      matchStatus: string;
      identityVerified: boolean;
    }>;
    queueRecordsChecked?: number;
    databaseWrites?: number;
    lifecycleUpdates?: number;
    automaticPublication?: number;
    fetchInfo?: {
      status?: number;
      finalUrl?: string;
      contentType?: string | null;
    };
    diagnostic?: {
      htmlLength?: number;
      tableCount?: number;
      totalRows?: number;
      rowsWithSixOrMoreCells?: number;
      dateCandidates?: number;
      equityOrSmeCandidates?: number;
      rejectedRows?: number;
      parsedListings?: number;
      pageTitle?: string | null;
      headerSamples?: string[][];
      htmlContainsRecentListing?: boolean;
      htmlContainsAccessDenied?: boolean;
      htmlContainsJavaScript?: boolean;
    };
  };
};

export default function NseListingCollectorButton() {
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<Result | null>(null);

  async function runCollection() {
    setLoading(true);
    setResult(null);

    try {
      const response = await fetch(
        "/api/automation/ipo-collect-nse",
        {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
          },
        }
      );

      const contentType =
        response.headers.get("content-type") || "";

      if (!contentType.includes("application/json")) {
        const text = await response.text();

        throw new Error(
          `Non-JSON response. HTTP ${response.status}. ${text.slice(0, 500)}`
        );
      }

      const data = (await response.json()) as Result;

      // Preserve API diagnostic response even on HTTP 502.
      setResult(data);
    } catch (error) {
      setResult({
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Unknown error",
      });
    } finally {
      setLoading(false);
    }
  }

  const diagnostic = result?.collection?.diagnostic;
  const fetchInfo = result?.collection?.fetchInfo;
  const collection = result?.collection;

  return (
    <div className="rounded-2xl border border-cyan-500/20 bg-slate-900 p-5">
      <p className="text-xs font-bold tracking-wider text-cyan-400">
        NSE LISTING VERIFICATION
      </p>

      <h3 className="mt-2 text-lg font-bold">
        NSE Recent Equity Listing Dry Run
      </h3>

      <p className="mt-2 text-sm text-slate-400">
        Read-only NSE listing preview. No evidence insertion,
        IPO status update, linking, or publication will occur.
      </p>

      <button
        type="button"
        onClick={runCollection}
        disabled={loading}
        className="mt-4 rounded-lg bg-cyan-600 px-5 py-3 text-sm font-semibold text-white transition hover:bg-cyan-500 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {loading ? "Checking NSE..." : "Run Read-only Dry Run"}
      </button>

      {result && (
        <div className="mt-4 rounded-lg border border-slate-700 bg-slate-950 p-4">
          {result.error && (
            <p className="mb-3 text-sm text-red-400">
              API Error: {result.error}
            </p>
          )}

          {result.message && (
            <p className="mb-3 text-sm text-slate-200">
              {result.message}
            </p>
          )}

          {collection?.success ? (
            <>
              <p className="font-semibold text-emerald-400">
                Dry Run completed
              </p>

              <div className="mt-3 grid grid-cols-2 gap-3 text-sm">
                <p>Detected: <strong>{collection.detected ?? 0}</strong></p>
                <p>Possible matches: <strong>{collection.matched ?? 0}</strong></p>
                <p>Unmatched: <strong>{collection.unmatched ?? 0}</strong></p>
                <p>Ambiguous: <strong>{collection.ambiguous ?? 0}</strong></p>
                <p>Queue checked: <strong>{collection.queueRecordsChecked ?? 0}</strong></p>
                <p>Database writes: <strong>{collection.databaseWrites ?? 0}</strong></p>
              </div>

              {collection.preview?.map((item, index) => (
                <div
                  key={`${item.isin}-${index}`}
                  className="mt-3 rounded-lg border border-slate-700 p-3 text-xs"
                >
                  <p className="font-semibold text-white">
                    {item.companyName}
                  </p>
                  <p className="mt-1 text-slate-300">
                    Date: {item.listingDate} | Symbol: {item.symbol}
                  </p>
                  <p className="text-slate-300">
                    ISIN: {item.isin} | Type: {item.ipoType}
                  </p>
                  <p className="mt-1 text-cyan-300">
                    Match: {item.matchStatus}
                  </p>
                  <p className="text-amber-400">
                    Identity verified: No
                  </p>
                </div>
              ))}
            </>
          ) : (
            <p className="text-sm text-amber-400">
              NSE diagnostic information received. Parser result needs inspection.
            </p>
          )}

          {fetchInfo && (
            <div className="mt-4 border-t border-slate-700 pt-3">
              <p className="font-semibold text-cyan-400">
                NSE Fetch Information
              </p>
              <p className="mt-2 text-xs text-slate-300">
                HTTP Status: {fetchInfo.status ?? "N/A"}
              </p>
              <p className="mt-1 break-all text-xs text-slate-400">
                Final URL: {fetchInfo.finalUrl ?? "N/A"}
              </p>
              <p className="mt-1 text-xs text-slate-400">
                Content Type: {fetchInfo.contentType ?? "N/A"}
              </p>
            </div>
          )}

          {diagnostic && (
            <div className="mt-4 border-t border-slate-700 pt-3">
              <p className="font-semibold text-cyan-400">
                NSE Parser Diagnostics
              </p>

              <div className="mt-3 grid grid-cols-2 gap-3 text-xs text-slate-300">
                <p>HTML Length: <strong>{diagnostic.htmlLength ?? 0}</strong></p>
                <p>Tables: <strong>{diagnostic.tableCount ?? 0}</strong></p>
                <p>Total Rows: <strong>{diagnostic.totalRows ?? 0}</strong></p>
                <p>Rows with 6+ cells: <strong>{diagnostic.rowsWithSixOrMoreCells ?? 0}</strong></p>
                <p>Date Candidates: <strong>{diagnostic.dateCandidates ?? 0}</strong></p>
                <p>Equity/SME Candidates: <strong>{diagnostic.equityOrSmeCandidates ?? 0}</strong></p>
                <p>Rejected Rows: <strong>{diagnostic.rejectedRows ?? 0}</strong></p>
                <p>Parsed Listings: <strong>{diagnostic.parsedListings ?? 0}</strong></p>
              </div>

              <div className="mt-3 space-y-2 text-xs text-slate-300">
                <p>Page Title: {diagnostic.pageTitle ?? "N/A"}</p>
                <p>
                  Recent Listing Text: {diagnostic.htmlContainsRecentListing ? "Yes" : "No"}
                </p>
                <p>
                  Access Denied/Captcha: {diagnostic.htmlContainsAccessDenied ? "Yes" : "No"}
                </p>
                <p>
                  JavaScript/JSON Markers: {diagnostic.htmlContainsJavaScript ? "Yes" : "No"}
                </p>
              </div>

              {diagnostic.headerSamples?.length ? (
                <div className="mt-4">
                  <p className="mb-2 font-semibold text-cyan-300">
                    First Row Samples
                  </p>
                  {diagnostic.headerSamples.map((cells, index) => (
                    <div
                      key={index}
                      className="mb-2 break-words rounded-lg border border-slate-700 p-2 text-xs text-slate-300"
                    >
                      Row {index + 1}: {cells.join(" | ")}
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          )}

          <p className="mt-4 text-xs text-slate-500">
            Read-only diagnostic. No IPO records are linked,
            approved, verified, or published.
          </p>

          <button
            type="button"
            onClick={() =>
              navigator.clipboard?.writeText(
                JSON.stringify(result, null, 2)
              )
          }
            className="mt-3 rounded-lg border border-slate-600 px-3 py-2 text-xs text-slate-300 hover:bg-slate-800"
          >
            Copy Diagnostic Result
          </button>
        </div>
      )}
    </div>
  );
}
