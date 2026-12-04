
"use client";

import { useCallback, useEffect, useState } from "react";

type EvidenceRecord = {
  id: string;
  queue_id: string | null;
  source_name: string;
  source_url: string;
  evidence_type: string;
  field_name: string | null;
  field_value: string | null;
  issuer_name: string | null;
  is_official_source: boolean;
  validation_status: string;
  observed_at: string | null;
  candidate_id: string | null;
  document_type: string | null;
  underlying_document_type: string | null;
  document_classification_status: string;
  issuer_identity_status: string;
  detected_ipo_type: string | null;
  classification_source_url: string | null;
  created_at: string;
};

type EvidenceDetail = EvidenceRecord & {
  metadata: Record<string, unknown> | null;
};

type ApiResponse = {
  success: boolean;
  mode: string;
  database_writes: boolean;
  page: number;
  page_size: number;
  total_records: number;
  total_pages: number;
  returned_records: number;
  records: EvidenceRecord[];
  error?: string;
};

type DetailApiResponse = {
  success: boolean;
  mode: string;
  database_writes: boolean;
  record: EvidenceDetail;
  related_evidence: EvidenceDetail[];
  related_count: number;
  error?: string;
};

const documentTypes = [
  ["", "All document types"],
  ["drhp", "DRHP"],
  ["udrhp_i", "UDRHP-I"],
  ["draft_abridged_prospectus", "Draft Abridged Prospectus"],
  ["rhp", "RHP"],
  ["prospectus", "Prospectus"],
  ["addendum", "Addendum"],
  ["other", "Other"],
];

const statusOptions = [
  ["", "All statuses"],
  ["unverified", "Unverified"],
  ["verified", "Verified"],
  ["ambiguous", "Ambiguous"],
  ["conflict", "Conflict"],
];

function Status({ value }: { value: string | null }) {
  const status = value || "Not detected";

  const styles: Record<string, string> = {
    verified: "bg-green-100 text-green-800",
    valid: "bg-green-100 text-green-800",
    unverified: "bg-amber-100 text-amber-800",
    ambiguous: "bg-orange-100 text-orange-800",
    conflict: "bg-red-100 text-red-800",
    invalid: "bg-red-100 text-red-800",
  };

  return (
    <span
      className={`inline-block rounded-full px-2.5 py-1 text-xs font-semibold ${
        styles[status] || "bg-gray-100 text-gray-700"
      }`}
    >
      {status.replaceAll("_", " ")}
    </span>
  );
}

function FilterSelect({
  value,
  onChange,
  options,
}: {
  value: string;
  onChange: (value: string) => void;
  options: string[][];
}) {
  return (
    <select
      value={value}
      onChange={(event) => onChange(event.target.value)}
      className="w-full rounded-lg border border-gray-300 bg-white px-3 py-2.5 text-sm text-gray-800 outline-none focus:border-blue-500"
    >
      {options.map(([optionValue, label]) => (
        <option key={optionValue} value={optionValue}>
          {label}
        </option>
      ))}
    </select>
  );
}

function DetailField({
  label,
  value,
}: {
  label: string;
  value: string | null | undefined;
}) {
  return (
    <div className="rounded-lg border bg-gray-50 p-3">
      <p className="text-xs font-medium text-gray-500">{label}</p>
      <p className="mt-1 break-all text-sm font-semibold text-gray-900">
        {value || "Not available"}
      </p>
    </div>
  );
}

export default function EvidenceReviewPage() {
  const [data, setData] = useState<ApiResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const [page, setPage] = useState(1);
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");

  const [documentStatus, setDocumentStatus] = useState("");
  const [issuerStatus, setIssuerStatus] = useState("");
  const [validationStatus, setValidationStatus] = useState("");
  const [documentType, setDocumentType] = useState("");

  // Detail view state
  const [selectedEvidenceId, setSelectedEvidenceId] = useState("");
  const [detail, setDetail] = useState<DetailApiResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");

  const fetchEvidence = useCallback(async () => {
    setLoading(true);
    setError("");

    try {
      const params = new URLSearchParams({
        page: String(page),
        pageSize: "20",
        search,
        documentStatus,
        issuerStatus,
        validationStatus,
        documentType,
      });

      const response = await fetch(
        `/api/automation/sebi-evidence-review?${params.toString()}`,
        {
          method: "GET",
          cache: "no-store",
          credentials: "same-origin",
        }
      );

      const result = await response.json();

      if (!response.ok || !result.success) {
        throw new Error(result.error || "Evidence data load nahi ho paya.");
      }

      setData(result);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Something went wrong."
      );
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [
    page,
    search,
    documentStatus,
    issuerStatus,
    validationStatus,
    documentType,
  ]);

  useEffect(() => {
    fetchEvidence();
  }, [fetchEvidence]);

  async function openDetails(id: string) {
    setSelectedEvidenceId(id);
    setDetail(null);
    setDetailError("");
    setDetailLoading(true);

    try {
      const response = await fetch(
        `/api/automation/sebi-evidence-review/${id}`,
        {
          method: "GET",
          cache: "no-store",
          credentials: "same-origin",
        }
      );

      const result: DetailApiResponse = await response.json();

      if (!response.ok || !result.success) {
        throw new Error(result.error || "Evidence details load nahi ho paye.");
      }

      setDetail(result);
    } catch (err) {
      setDetailError(
        err instanceof Error ? err.message : "Something went wrong."
      );
    } finally {
      setDetailLoading(false);
    }
  }

  function closeDetails() {
    setSelectedEvidenceId("");
    setDetail(null);
    setDetailError("");
    setDetailLoading(false);
  }

  function applySearch() {
    setPage(1);
    setSearch(searchInput.trim());
  }

  function resetFilters() {
    setPage(1);
    setSearchInput("");
    setSearch("");
    setDocumentStatus("");
    setIssuerStatus("");
    setValidationStatus("");
    setDocumentType("");
  }

  const records = data?.records || [];

  const issuerVerified = records.filter(
    (record) => record.issuer_identity_status === "verified"
  ).length;

  const documentVerified = records.filter(
    (record) => record.document_classification_status === "verified"
  ).length;

  return (
    <main className="min-h-screen bg-gray-50 px-4 py-6 text-gray-900 sm:px-6">
      <div className="mx-auto max-w-7xl space-y-6">

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-xs font-bold tracking-[0.2em] text-blue-700">
              CAPITAL360IPO / AUTOMATION
            </p>
            <h1 className="mt-2 text-2xl font-bold sm:text-3xl">
              SEBI Evidence Review
            </h1>
            <p className="mt-1 text-sm text-gray-500">
              Official SEBI filing aur document evidence management
            </p>
          </div>

          <button
            onClick={fetchEvidence}
            disabled={loading}
            className="rounded-lg bg-blue-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-blue-800 disabled:opacity-50"
          >
            {loading ? "Loading..." : "Refresh Data"}
          </button>
        </div>

        <div className="rounded-xl border border-green-200 bg-green-50 p-4">
          <div className="flex items-center gap-2">
            <span className="h-2.5 w-2.5 rounded-full bg-green-600" />
            <p className="text-sm font-bold text-green-800">
              Read-only mode active
            </p>
          </div>
          <p className="mt-1 text-xs text-green-800">
            Is page par koi verification, approval ya database update action
            available nahi hai. View Details sirf evidence read karta hai.
          </p>
        </div>

        <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-xl border bg-white p-5 shadow-sm">
            <p className="text-sm text-gray-500">Total Matching Evidence</p>
            <p className="mt-2 text-3xl font-bold">
              {data?.total_records ?? "—"}
            </p>
          </div>

          <div className="rounded-xl border bg-white p-5 shadow-sm">
            <p className="text-sm text-gray-500">Records on This Page</p>
            <p className="mt-2 text-3xl font-bold">
              {data?.returned_records ?? "—"}
            </p>
          </div>

          <div className="rounded-xl border bg-white p-5 shadow-sm">
            <p className="text-sm text-gray-500">Issuer Verified on Page</p>
            <p className="mt-2 text-3xl font-bold text-green-700">
              {loading ? "—" : issuerVerified}
            </p>
          </div>

          <div className="rounded-xl border bg-white p-5 shadow-sm">
            <p className="text-sm text-gray-500">
              Classification Verified on Page
            </p>
            <p className="mt-2 text-3xl font-bold text-green-700">
              {loading ? "—" : documentVerified}
            </p>
          </div>
        </section>

        <section className="rounded-xl border bg-white p-5 shadow-sm">
          <h2 className="text-lg font-bold">Search & Filters</h2>

          <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <div className="sm:col-span-2 lg:col-span-3">
              <label className="mb-1 block text-xs font-semibold text-gray-600">
                Company Name
              </label>
              <div className="flex gap-2">
                <input
                  value={searchInput}
                  onChange={(event) => setSearchInput(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") applySearch();
                  }}
                  placeholder="Company name search karein..."
                  className="min-w-0 flex-1 rounded-lg border border-gray-300 px-3 py-2.5 text-sm outline-none focus:border-blue-500"
                />
                <button
                  onClick={applySearch}
                  className="rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white"
                >
                  Search
                </button>
              </div>
            </div>

            <div>
              <label className="mb-1 block text-xs font-semibold text-gray-600">
                Document Classification
              </label>
              <FilterSelect
                value={documentStatus}
                onChange={(value) => {
                  setPage(1);
                  setDocumentStatus(value);
                }}
                options={statusOptions}
              />
            </div>

            <div>
              <label className="mb-1 block text-xs font-semibold text-gray-600">
                Issuer Identity
              </label>
              <FilterSelect
                value={issuerStatus}
                onChange={(value) => {
                  setPage(1);
                  setIssuerStatus(value);
                }}
                options={statusOptions}
              />
            </div>

            <div>
              <label className="mb-1 block text-xs font-semibold text-gray-600">
                Validation Status
              </label>
              <FilterSelect
                value={validationStatus}
                onChange={(value) => {
                  setPage(1);
                  setValidationStatus(value);
                }}
                options={[
                  ["", "All validation statuses"],
                  ["unverified", "Unverified"],
                  ["valid", "Valid"],
                  ["invalid", "Invalid"],
                  ["conflict", "Conflict"],
                ]}
              />
            </div>

            <div>
              <label className="mb-1 block text-xs font-semibold text-gray-600">
                Document Type
              </label>
              <FilterSelect
                value={documentType}
                onChange={(value) => {
                  setPage(1);
                  setDocumentType(value);
                }}
                options={documentTypes}
              />
            </div>
          </div>

          <button
            onClick={resetFilters}
            className="mt-4 text-sm font-semibold text-blue-700 hover:underline"
          >
            Reset all filters
          </button>
        </section>

        <section className="overflow-hidden rounded-xl border bg-white shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b p-4">
            <div>
              <h2 className="font-bold">SEBI Evidence Records</h2>
              <p className="text-xs text-gray-500">
                Official source records — verification pending
              </p>
            </div>
            <span className="rounded-full bg-gray-100 px-3 py-1 text-xs font-semibold text-gray-700">
              Page {data?.page ?? page} of {data?.total_pages ?? "—"}
            </span>
          </div>

          {error && (
            <div className="m-4 rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700">
              <p className="font-bold">Data load error</p>
              <p className="mt-1">{error}</p>
              <p className="mt-2 text-xs">
                Owner/Admin login check karein aur Refresh Data dabayein.
              </p>
            </div>
          )}

          {loading ? (
            <div className="p-10 text-center text-sm text-gray-500">
              Evidence records load ho rahe hain...
            </div>
          ) : !error && records.length === 0 ? (
            <div className="p-10 text-center text-sm text-gray-500">
              Koi matching evidence record nahi mila.
            </div>
          ) : (
            <div className="divide-y">
              {records.map((record) => (
                <article key={record.id} className="space-y-3 p-4 sm:p-5">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <h3 className="font-bold text-gray-900">
                        {record.issuer_name || "Issuer name unavailable"}
                      </h3>
                      <p className="mt-1 break-all text-xs text-gray-400">
                        ID: {record.id}
                      </p>
                    </div>
                    <Status value={record.validation_status} />
                  </div>

                  <div className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
                    <div>
                      <p className="text-xs text-gray-500">Evidence Type</p>
                      <p className="mt-1 font-medium">
                        {record.evidence_type.replaceAll("_", " ")}
                      </p>
                    </div>

                    <div>
                      <p className="text-xs text-gray-500">
                        Document Classification
                      </p>
                      <div className="mt-1">
                        <Status value={record.document_classification_status} />
                      </div>
                    </div>

                    <div>
                      <p className="text-xs text-gray-500">Issuer Identity</p>
                      <div className="mt-1">
                        <Status value={record.issuer_identity_status} />
                      </div>
                    </div>

                    <div>
                      <p className="text-xs text-gray-500">Document Type</p>
                      <p className="mt-1 font-medium">
                        {record.document_type || "Not detected"}
                      </p>
                    </div>

                    <div>
                      <p className="text-xs text-gray-500">IPO Type</p>
                      <p className="mt-1 font-medium">
                        {record.detected_ipo_type || "Not verified"}
                      </p>
                    </div>

                    <div>
                      <p className="text-xs text-gray-500">SEBI Official Source</p>
                      <p className="mt-1 font-medium">
                        {record.is_official_source ? "Yes" : "No"}
                      </p>
                    </div>
                  </div>

                  {record.field_value && (
                    <div className="rounded-lg bg-gray-50 p-3">
                      <p className="text-xs text-gray-500">
                        {record.field_name || "Evidence value"}
                      </p>
                      <p className="mt-1 break-all text-sm">
                        {record.field_value}
                      </p>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-4 border-t pt-3">
                    <button
                      onClick={() => openDetails(record.id)}
                      className="rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-800"
                    >
                      View Details
                    </button>

                    <a
                      href={record.source_url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-sm font-semibold text-blue-700 hover:underline"
                    >
                      Open SEBI Source ↗
                    </a>

                    {record.classification_source_url &&
                      record.classification_source_url !== record.source_url && (
                        <a
                          href={record.classification_source_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-sm font-semibold text-blue-700 hover:underline"
                        >
                          Open Classification Source ↗
                        </a>
                      )}
                  </div>

                  <p className="text-xs text-gray-400">
                    Added: {new Date(record.created_at).toLocaleString("en-IN")}
                  </p>
                </article>
              ))}
            </div>
          )}

          <div className="flex items-center justify-between gap-3 border-t p-4">
            <button
              onClick={() => setPage((current) => Math.max(1, current - 1))}
              disabled={loading || page <= 1}
              className="rounded-lg border px-4 py-2 text-sm font-semibold disabled:cursor-not-allowed disabled:opacity-40"
            >
              Previous
            </button>

            <p className="text-xs text-gray-500">
              Page {data?.page ?? page} / {data?.total_pages ?? "—"}
            </p>

            <button
              onClick={() =>
                setPage((current) =>
                  Math.min(data?.total_pages || current, current + 1)
                )
              }
              disabled={
                loading ||
                !data ||
                page >= data.total_pages ||
                data.total_pages === 0
              }
              className="rounded-lg border px-4 py-2 text-sm font-semibold disabled:cursor-not-allowed disabled:opacity-40"
            >
              Next
            </button>
          </div>
        </section>

        <section className="rounded-xl border border-amber-200 bg-amber-50 p-4">
          <h2 className="font-bold text-amber-900">Important Review Rules</h2>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-amber-900">
            <li>SEBI source hone se document automatically verified nahi hota.</li>
            <li>PDF filename se document type final decide nahi hoga.</li>
            <li>Issuer identity aur document classification alag checks hain.</li>
            <li>DRHP filing listing aur PDF document ko alag evidence maana jayega.</li>
            <li>Is page se abhi database mein koi change nahi hota.</li>
          </ul>
        </section>
      </div>

      {/* Evidence detail modal */}
      {selectedEvidenceId && (
        <div
          className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/60 p-3 py-6 sm:p-6"
          onClick={closeDetails}
        >
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="evidence-detail-title"
            className="my-auto w-full max-w-4xl rounded-2xl bg-white shadow-2xl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-3 border-b p-4 sm:p-5">
              <div>
                <p className="text-xs font-bold tracking-wider text-blue-700">
                  CAPITAL360IPO / EVIDENCE DETAIL
                </p>
                <h2
                  id="evidence-detail-title"
                  className="mt-1 text-xl font-bold"
                >
                  Evidence Details
                </h2>
                <p className="mt-1 text-xs text-gray-500">
                  Read-only record view
                </p>
              </div>

              <button
                onClick={closeDetails}
                aria-label="Close details"
                className="rounded-lg border px-3 py-2 text-sm font-semibold hover:bg-gray-100"
              >
                Close ✕
              </button>
            </div>

            {detailLoading ? (
              <div className="p-12 text-center text-sm text-gray-500">
                Complete evidence details load ho rahe hain...
              </div>
            ) : detailError ? (
              <div className="m-4 rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700">
                <p className="font-bold">Detail load error</p>
                <p className="mt-1">{detailError}</p>
                <button
                  onClick={() => openDetails(selectedEvidenceId)}
                  className="mt-3 rounded-lg bg-red-700 px-4 py-2 font-semibold text-white"
                >
                  Retry
                </button>
              </div>
            ) : detail ? (
              <div className="max-h-[75vh] space-y-5 overflow-y-auto p-4 sm:p-6">
                <div>
                  <h3 className="text-lg font-bold">
                    {detail.record.issuer_name || "Issuer name unavailable"}
                  </h3>
                  <p className="mt-1 break-all text-xs text-gray-500">
                    Evidence ID: {detail.record.id}
                  </p>
                </div>

                <div className="rounded-lg border border-green-200 bg-green-50 p-3">
                  <p className="text-sm font-bold text-green-800">
                    Read-only detail response
                  </p>
                  <p className="mt-1 text-xs text-green-800">
                    Database writes: {String(detail.database_writes)}. Is view
                    se koi record update ya approve nahi hota.
                  </p>
                </div>

                <div>
                  <h3 className="mb-3 font-bold">Evidence Information</h3>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <DetailField label="Source Name" value={detail.record.source_name} />
                    <DetailField label="Evidence Type" value={detail.record.evidence_type} />
                    <DetailField label="Field Name" value={detail.record.field_name} />
                    <DetailField label="Field Value" value={detail.record.field_value} />
                    <DetailField label="Queue ID" value={detail.record.queue_id} />
                    <DetailField label="Candidate ID" value={detail.record.candidate_id} />
                    <DetailField label="Official Source" value={detail.record.is_official_source ? "Yes" : "No"} />
                    <DetailField label="Validation Status" value={detail.record.validation_status} />
                    <DetailField label="Observed At" value={detail.record.observed_at ? new Date(detail.record.observed_at).toLocaleString("en-IN") : null} />
                    <DetailField label="Created At" value={new Date(detail.record.created_at).toLocaleString("en-IN")} />
                  </div>
                </div>

                <div>
                  <h3 className="mb-3 font-bold">Document & Issuer Classification</h3>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="rounded-lg border p-3">
                      <p className="text-xs text-gray-500">Document Classification Status</p>
                      <div className="mt-2">
                        <Status value={detail.record.document_classification_status} />
                      </div>
                    </div>

                    <div className="rounded-lg border p-3">
                      <p className="text-xs text-gray-500">Issuer Identity Status</p>
                      <div className="mt-2">
                        <Status value={detail.record.issuer_identity_status} />
                      </div>
                    </div>

                    <DetailField label="Document Type" value={detail.record.document_type} />
                    <DetailField label="Underlying Document Type" value={detail.record.underlying_document_type} />
                    <DetailField label="Detected IPO Type" value={detail.record.detected_ipo_type} />
                  </div>
                </div>

                <div>
                  <h3 className="mb-3 font-bold">Source Links</h3>
                  <div className="space-y-2 break-all rounded-lg border p-3 text-sm">
                    <div>
                      <p className="text-xs text-gray-500">SEBI Source URL</p>
                      <a
                        href={detail.record.source_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-semibold text-blue-700 hover:underline"
                      >
                        {detail.record.source_url} ↗
                      </a>
                    </div>

                    {detail.record.classification_source_url && (
                      <div className="border-t pt-2">
                        <p className="text-xs text-gray-500">Classification Source URL</p>
                        <a
                          href={detail.record.classification_source_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="font-semibold text-blue-700 hover:underline"
                        >
                          {detail.record.classification_source_url} ↗
                        </a>
                      </div>
                    )}
                  </div>
                </div>

                <div>
                  <h3 className="mb-3 font-bold">Stored Metadata</h3>
                  <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded-lg bg-gray-900 p-4 text-xs text-green-300">
                    {detail.record.metadata
                      ? JSON.stringify(detail.record.metadata, null, 2)
                      : "No metadata available"}
                  </pre>
                </div>

                <div>
                  <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                    <h3 className="font-bold">Related Evidence Records</h3>
                    <span className="rounded-full bg-gray-100 px-3 py-1 text-xs font-semibold">
                      {detail.related_count} record(s)
                    </span>
                  </div>

                  {detail.related_evidence.length === 0 ? (
                    <p className="rounded-lg bg-gray-50 p-4 text-sm text-gray-500">
                      Is queue ID se koi related evidence record nahi mila.
                    </p>
                  ) : (
                    <div className="space-y-3">
                      {detail.related_evidence.map((related) => (
                        <div
                          key={related.id}
                          className="rounded-lg border p-3"
                        >
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <p className="font-semibold">
                              {related.issuer_name || "Issuer unavailable"}
                            </p>
                            <Status value={related.validation_status} />
                          </div>

                          <p className="mt-1 text-xs text-gray-500">
                            {related.evidence_type.replaceAll("_", " ")}
                          </p>

                          <p className="mt-2 break-all text-xs text-gray-600">
                            {related.source_url}
                          </p>

                          <div className="mt-2 flex flex-wrap gap-3 text-xs">
                            <span>
                              Document: {related.document_type || "Not detected"}
                            </span>
                            <span>
                              Issuer: {related.issuer_identity_status}
                            </span>
                          </div>

                          <a
                            href={related.source_url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="mt-2 inline-block text-xs font-semibold text-blue-700 hover:underline"
                          >
                            Open this source ↗
                          </a>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
                  <p className="font-bold">Review reminder</p>
                  <p className="mt-1">
                    SEBI listing title, PDF filename ya official source hone
                    se document classification automatically verified nahi
                    hoti. Verification status abhi database mein unchanged hai.
                  </p>
                </div>
              </div>
            ) : null}

            <div className="flex justify-end border-t p-4">
              <button
                onClick={closeDetails}
                className="rounded-lg border px-5 py-2 text-sm font-semibold hover:bg-gray-100"
              >
                Close Details
              </button>
            </div>
          </section>
        </div>
      )}
    </main>
  );
}
