
"use client";

import { useState } from "react";

export default function NseDataAnalysisDryRunButton() {
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<unknown>(null);
  const [error, setError] = useState("");

  async function runDryRun() {
    setLoading(true);
    setError("");
    setResult(null);

    try {
      const response = await fetch(
        "/api/automation/nse-dry-run",
        {
          method: "GET",
          cache: "no-store",
          credentials: "same-origin",
          headers: {
            "X-Requested-With": "XMLHttpRequest",
          },
        }
      );

      const data = await response.json();

      if (!response.ok || data.success === false) {
        throw new Error(
          data.error || `Request failed: ${response.status}`
        );
      }

      setResult(data);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "NSE Dry Run failed."
      );
    } finally {
      setLoading(false);
    }
  }

  return (
    <section className="rounded-xl border border-cyan-800 bg-slate-900 p-5">
      <h2 className="text-lg font-semibold text-cyan-300">
        NSE DATA ANALYSIS DRY RUN
      </h2>

      <p className="mt-2 text-sm text-slate-400">
        Analyze NSE current, upcoming and historical IPO records.
        Compare company names and IPO types with SEBI records.
        Read-only test. No database changes.
      </p>

      <button
        type="button"
        onClick={runDryRun}
        disabled={loading}
        className="mt-4 rounded-lg bg-cyan-600 px-5 py-3 text-sm font-semibold text-white hover:bg-cyan-500 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {loading ? "Analyzing NSE Data..." : "Run NSE Data Analysis Dry Run"}
      </button>

      {error && (
        <div className="mt-4 rounded-lg border border-red-800 bg-red-950 p-3 text-sm text-red-300">
          {error}
        </div>
      )}

      {result !== null && (
        <div className="mt-4">
          <h3 className="mb-2 font-semibold text-green-400">
            Dry Run Result
          </h3>

          <pre className="max-h-[600px] overflow-auto rounded-lg border border-slate-700 bg-slate-950 p-4 text-xs text-green-300">
            {JSON.stringify(result, null, 2)}
          </pre>
        </div>
      )}
    </section>
  );
}
