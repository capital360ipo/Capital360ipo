
"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import SiteHeader from "@/components/SiteHeader";
import { supabase } from "@/lib/supabase";

type IPO = {
  id: string;
  company_name: string;
  price_band: string | null;
  open_date: string | null;
  close_date: string | null;
  listing_date: string | null;
  status: string | null;
  ipo_type: string | null;
  drhp_filed_date: string | null;
};

type LifecycleStage = "drhp_filed" | "udrhp_filed" | "rhp_filed";

type LifecycleFiling = {
  company_name: string;
  ipo_type: string | null;
  lifecycle_stage: LifecycleStage;
  stage_label: string;
  effective_date: string | null;
  source_url: string;
  status_label: string;
  queue_id: string;
};

type StatusFilter =
  | "All"
  | "Upcoming"
  | "Open"
  | "Past"
  | "RHP Filed";

type TypeFilter = "All Types" | "Mainboard" | "SME";

const TEST_IPO_ID = "1ea4a898-8628-4d30-b117-e5f8d198bea9";

const SELECTED_IPO_COLUMNS =
  "id, company_name, price_band, open_date, close_date, listing_date, status, ipo_type, drhp_filed_date";

function todayDate() {
  const now = new Date();

  return [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
  ].join("-");
}

function formatDate(date: string | null) {
  if (!date) return "Not announced";

  const parsed = new Date(`${date}T00:00:00`);

  if (Number.isNaN(parsed.getTime())) {
    return "Not announced";
  }

  return parsed.toLocaleDateString("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}

function getCategory(
  ipo: IPO
): "Upcoming" | "Open" | "Past" | "Other" {
  const status = (ipo.status || "").toLowerCase().trim();

  if (
    ["postponed", "withdrawn", "cancelled", "canceled"].includes(status)
  ) {
    return "Other";
  }

  const today = todayDate();

  if (ipo.open_date && ipo.open_date > today) {
    return "Upcoming";
  }

  if (
    ipo.open_date &&
    ipo.close_date &&
    ipo.open_date <= today &&
    ipo.close_date >= today
  ) {
    return "Open";
  }

  if (ipo.close_date && ipo.close_date < today) {
    return "Past";
  }

  return "Other";
}

function normalizeIpoType(value: string | null): string {
  const type = (value || "")
    .toLowerCase()
    .replace(/[^a-z]/g, "");

  if (type === "mainboard" || type === "main") {
    return "mainboard";
  }

  if (type === "sme" || type === "smallmediumenterprise") {
    return "sme";
  }

  return type;
}

function filterByType(
  ipoType: string | null,
  type: TypeFilter
) {
  if (type === "All Types") {
    return true;
  }

  return normalizeIpoType(ipoType) ===
    normalizeIpoType(type);
}

function isLifecycleStage(value: unknown): value is LifecycleStage {
  return (
    value === "drhp_filed" ||
    value === "udrhp_filed" ||
    value === "rhp_filed"
  );
}

function isOfficialSebiUrl(value: string): boolean {
  try {
    const url = new URL(value);

    return (
      url.protocol === "https:" &&
      (
        url.hostname === "sebi.gov.in" ||
        url.hostname.endsWith(".sebi.gov.in")
      )
    );
  } catch {
    return false;
  }
}

function validateLifecycleFilings(
  value: unknown
): LifecycleFiling[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.filter((item): item is LifecycleFiling => {
    if (!item || typeof item !== "object") {
      return false;
    }

    const filing = item as Record<string, unknown>;

    return (
      typeof filing.company_name === "string" &&
      filing.company_name.trim().length > 0 &&
      isLifecycleStage(filing.lifecycle_stage) &&
      typeof filing.queue_id === "string" &&
      filing.queue_id.length > 0 &&
      typeof filing.source_url === "string" &&
      isOfficialSebiUrl(filing.source_url) &&
      typeof filing.status_label === "string"
    );
  });
}

function IPOCard({ ipo }: { ipo: IPO }) {
  const category = getCategory(ipo);

  return (
    <article className="group rounded-2xl border border-slate-200 bg-white p-5 shadow-sm transition duration-300 hover:-translate-y-1 hover:border-teal-300 hover:shadow-xl sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-lg font-extrabold text-slate-900 sm:text-xl">
            {ipo.company_name?.trim() || "IPO"}
          </h3>

          <p className="mt-1 text-xs font-semibold tracking-wide text-slate-400">
            {ipo.ipo_type?.toUpperCase() || "IPO"}
          </p>
        </div>

        <span className="rounded-full bg-teal-50 px-3 py-1 text-xs font-bold text-teal-700 ring-1 ring-teal-100">
          {category === "Other"
            ? ipo.status || "IPO"
            : category}
        </span>
      </div>

      <div className="my-6 grid grid-cols-2 gap-x-4 gap-y-6 border-y border-slate-100 py-6">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wide text-slate-400">
            Price Band
          </p>
          <p className="mt-2 font-bold text-slate-800">
            {ipo.price_band || "Not announced"}
          </p>
        </div>

        <div>
          <p className="text-xs font-semibold uppercase tracking-wide text-slate-400">
            Opening Date
          </p>
          <p className="mt-2 font-bold text-slate-800">
            {formatDate(ipo.open_date)}
          </p>
        </div>

        <div>
          <p className="text-xs font-semibold uppercase tracking-wide text-slate-400">
            Closing Date
          </p>
          <p className="mt-2 font-bold text-slate-800">
            {formatDate(ipo.close_date)}
          </p>
        </div>

        <div>
          <p className="text-xs font-semibold uppercase tracking-wide text-slate-400">
            Listing Date
          </p>
          <p className="mt-2 font-bold text-slate-800">
            {formatDate(ipo.listing_date)}
          </p>
        </div>
      </div>

      <Link
        href={`/ipos/${encodeURIComponent(ipo.id)}`}
        className="flex w-full items-center justify-center rounded-xl bg-slate-900 px-5 py-3.5 font-bold text-white transition hover:bg-teal-700"
      >
        View Full IPO Details
        <span className="ml-2">→</span>
      </Link>
    </article>
  );
}

function LifecycleCard({
  filing,
}: {
  filing: LifecycleFiling;
}) {
  const isRhp = filing.lifecycle_stage === "rhp_filed";
  const isUdrhp = filing.lifecycle_stage === "udrhp_filed";

  return (
    <article className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-lg font-extrabold text-slate-900">
            {filing.company_name}
          </h3>

          <p className="mt-1 text-xs font-semibold tracking-wide text-slate-400">
            {filing.ipo_type || "IPO type not verified"}
          </p>
        </div>

        <span
          className={`rounded-full px-3 py-1 text-xs font-bold ${
            isRhp
              ? "bg-teal-50 text-teal-700"
              : isUdrhp
                ? "bg-violet-50 text-violet-700"
                : "bg-blue-50 text-blue-700"
          }`}
        >
          {filing.status_label}
        </span>
      </div>

      <div className="my-5 rounded-xl border border-slate-100 bg-slate-50 p-4">
        <p className="text-xs font-semibold uppercase tracking-wide text-slate-400">
          Filing Date
        </p>

        <p className="mt-2 font-bold text-slate-800">
          {formatDate(filing.effective_date)}
        </p>

        <p className="mt-2 text-xs leading-5 text-slate-500">
          {isRhp
            ? filing.effective_date
              ? "RHP filing verified. Check the official issue announcement for opening and closing dates."
              : "RHP filing verified. Issue opening and closing dates are awaited."
            : isUdrhp
              ? "Updated Draft Red Herring Prospectus verified. This is not an open IPO."
              : "Draft Red Herring Prospectus verified. IPO opening dates are not yet confirmed."}
        </p>
      </div>

      <a
        href={filing.source_url}
        target="_blank"
        rel="noopener noreferrer"
        referrerPolicy="no-referrer"
        className="flex w-full items-center justify-center rounded-xl border border-slate-200 px-5 py-3.5 font-bold text-slate-800 transition hover:border-teal-300 hover:text-teal-700"
      >
        View Official SEBI Document ↗
      </a>
    </article>
  );
}

export default function IPOListPage() {
  const [ipos, setIpos] = useState<IPO[]>([]);
  const [filings, setFilings] = useState<LifecycleFiling[]>([]);

  const [ipoLoading, setIpoLoading] = useState(true);
  const [lifecycleLoading, setLifecycleLoading] = useState(true);

  const [ipoError, setIpoError] = useState("");
  const [lifecycleError, setLifecycleError] = useState("");

  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] =
    useState<StatusFilter>("All");
  const [typeFilter, setTypeFilter] =
    useState<TypeFilter>("All Types");

  useEffect(() => {
    let active = true;

    async function loadIpos() {
      try {
        const { data, error } = await supabase
          .from("ipo_master")
          .select(SELECTED_IPO_COLUMNS)
          .eq("publication_status", "published")
          .order("open_date", {
            ascending: true,
            nullsFirst: false,
          });

        if (error) {
          throw error;
        }

        if (active) {
          setIpos((data || []) as IPO[]);
          setIpoError("");
        }
      } catch (err) {
        if (active) {
          setIpoError(
            err instanceof Error
              ? err.message
              : "Unable to load published IPOs."
          );
        }
      } finally {
        if (active) {
          setIpoLoading(false);
        }
      }
    }

    async function loadLifecycle() {
      try {
        const response = await fetch(
          "/api/public/drhp-filings",
          { cache: "no-store" }
        );

        if (!response.ok) {
          throw new Error(
            `Lifecycle API request failed (${response.status}).`
          );
        }

        const data = await response.json();

        if (!data.success) {
          throw new Error(
            data.error || "Lifecycle data unavailable."
          );
        }

        const validatedFilings = validateLifecycleFilings(
          data.filings
        );

        if (active) {
          setFilings(validatedFilings);
          setLifecycleError("");
        }
      } catch (err) {
        if (active) {
          setLifecycleError(
            err instanceof Error
              ? err.message
              : "Unable to load verified filing stages."
          );
        }
      } finally {
        if (active) {
          setLifecycleLoading(false);
        }
      }
    }

    loadIpos();
    loadLifecycle();

    return () => {
      active = false;
    };
  }, []);

  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase();

    const published = ipos
      .filter((ipo) => ipo.id !== TEST_IPO_ID)
      .filter((ipo) =>
        (ipo.company_name || "").toLowerCase().includes(term)
      )
      .filter((ipo) =>
        filterByType(ipo.ipo_type, typeFilter)
      )
      .filter((ipo) => {
        if (statusFilter === "All") {
          return true;
        }

        if (statusFilter === "RHP Filed") {
          return false;
        }

        return getCategory(ipo) === statusFilter;
      });

    const lifecycle = filings
      .filter((item) =>
        item.company_name.toLowerCase().includes(term)
      )
      .filter((item) =>
        filterByType(item.ipo_type, typeFilter)
      );

    const drafts = lifecycle.filter(
      (item) =>
        item.lifecycle_stage === "drhp_filed" ||
        item.lifecycle_stage === "udrhp_filed"
    );

    const rhp = lifecycle.filter(
      (item) => item.lifecycle_stage === "rhp_filed"
    );

    return {
      published,
      drafts:
        statusFilter === "All" || statusFilter === "Upcoming"
          ? drafts
          : [],
      rhp:
        statusFilter === "All" || statusFilter === "RHP Filed"
          ? rhp
          : [],
    };
  }, [ipos, filings, search, statusFilter, typeFilter]);

  const total =
    filtered.published.length +
    filtered.drafts.length +
    filtered.rhp.length;

  const isLoading = ipoLoading || lifecycleLoading;

  return (
    <main className="min-h-screen bg-slate-50 text-slate-900">
      <SiteHeader />

      <section className="mx-auto max-w-7xl px-5 py-10 sm:py-14">
        <div className="overflow-hidden rounded-3xl bg-gradient-to-br from-slate-950 via-slate-800 to-teal-950 px-6 py-10 text-white shadow-xl sm:px-10 sm:py-14">
          <p className="text-sm font-bold tracking-[0.25em] text-teal-300">
            CAPITAL360IPO
          </p>

          <h1 className="mt-4 text-3xl font-black leading-tight sm:text-5xl">
            IPO Information Center
          </h1>

          <p className="mt-4 max-w-2xl text-sm leading-7 text-slate-300 sm:text-base">
            Discover IPO opportunities, company filings, issue details
            and important market information in one place.
          </p>

          <div className="mt-8 max-w-xl">
            <input
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search IPO by company name..."
              aria-label="Search IPO by company name"
              className="w-full rounded-xl border border-white/20 bg-white px-5 py-4 text-slate-900 shadow-lg outline-none placeholder:text-slate-400 focus:border-teal-400 focus:ring-4 focus:ring-teal-400/20"
            />
          </div>
        </div>

        <div className="mt-10">
          <h2 className="text-xl font-black">IPO Status</h2>

          <div className="mt-4 flex gap-2 overflow-x-auto pb-2">
            {(
              [
                "All",
                "Upcoming",
                "Open",
                "Past",
                "RHP Filed",
              ] as StatusFilter[]
            ).map((item) => (
              <button
                key={item}
                type="button"
                onClick={() => setStatusFilter(item)}
                aria-pressed={statusFilter === item}
                className={`shrink-0 rounded-full px-5 py-2.5 text-sm font-bold transition ${
                  statusFilter === item
                    ? "bg-slate-900 text-white shadow-md"
                    : "border border-slate-200 bg-white text-slate-600 hover:border-teal-300 hover:text-teal-700"
                }`}
              >
                {item}
              </button>
            ))}
          </div>
        </div>

        <div className="mt-5">
          <h2 className="text-xl font-black">IPO Type</h2>

          <div className="mt-4 flex gap-2 overflow-x-auto pb-2">
            {(
              ["All Types", "Mainboard", "SME"] as TypeFilter[]
            ).map((item) => (
              <button
                key={item}
                type="button"
                onClick={() => setTypeFilter(item)}
                aria-pressed={typeFilter === item}
                className={`shrink-0 rounded-full px-5 py-2.5 text-sm font-bold transition ${
                  typeFilter === item
                    ? "bg-teal-700 text-white shadow-md"
                    : "border border-slate-200 bg-white text-slate-600 hover:border-teal-300 hover:text-teal-700"
                }`}
              >
                {item}
              </button>
            ))}
          </div>
        </div>

        <div className="mt-8 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-2xl font-black">
              {statusFilter === "All"
                ? "All IPOs"
                : statusFilter === "RHP Filed"
                  ? "RHP Filed IPOs"
                  : `${statusFilter} IPOs`}
            </h2>

            <p className="mt-1 text-sm text-slate-500">
              Published IPOs and official filing stages
            </p>
          </div>

          <span className="rounded-full border border-teal-100 bg-teal-50 px-4 py-2 text-sm font-bold text-teal-700">
            {total} Results
          </span>
        </div>

        {ipoLoading && (
          <div className="mt-8 rounded-2xl border border-slate-200 bg-white py-12 text-center shadow-sm">
            <p className="font-medium text-slate-500">
              Loading published IPOs...
            </p>
          </div>
        )}

        {!ipoLoading && ipoError && (
          <div className="mt-8 rounded-2xl border border-red-200 bg-red-50 p-6 text-red-700">
            <h3 className="font-bold">
              Published IPOs could not be loaded
            </h3>
            <p className="mt-2 text-sm">{ipoError}</p>
          </div>
        )}

        {!ipoLoading && !ipoError && (
          <>
            {filtered.published.length > 0 && (
              <div className="mt-6 grid gap-6 md:grid-cols-2">
                {filtered.published.map((ipo) => (
                  <IPOCard key={ipo.id} ipo={ipo} />
                ))}
              </div>
            )}

            {!lifecycleLoading && filtered.drafts.length > 0 && (
              <section className="mt-12">
                <div className="mb-5 border-b border-slate-200 pb-4">
                  <h2 className="text-2xl font-black">
                    DRHP / UDRHP – Upcoming Pipeline
                  </h2>

                  <p className="mt-2 text-sm leading-6 text-slate-500">
                    Verified draft filings. These are not open IPOs
                    and opening dates are not confirmed.
                  </p>
                </div>

                <div className="grid gap-6 md:grid-cols-2">
                  {filtered.drafts.map((item) => (
                    <LifecycleCard
                      key={item.queue_id}
                      filing={item}
                    />
                  ))}
                </div>
              </section>
            )}

            {!lifecycleLoading && filtered.rhp.length > 0 && (
              <section className="mt-12">
                <div className="mb-5 border-b border-slate-200 pb-4">
                  <h2 className="text-2xl font-black">
                    RHP Filed – Issue Dates Awaited
                  </h2>

                  <p className="mt-2 text-sm leading-6 text-slate-500">
                    Verified Red Herring Prospectus filings.
                    RHP filing alone does not mean the IPO is open.
                    Check the official issue announcement for dates.
                  </p>
                </div>

                <div className="grid gap-6 md:grid-cols-2">
                  {filtered.rhp.map((item) => (
                    <LifecycleCard
                      key={item.queue_id}
                      filing={item}
                    />
                  ))}
                </div>
              </section>
            )}

            {lifecycleLoading && (
              <div className="mt-8 rounded-2xl border border-slate-200 bg-white py-10 text-center shadow-sm">
                <p className="font-medium text-slate-500">
                  Loading official filing stages...
                </p>
              </div>
            )}

            {!lifecycleLoading && lifecycleError && (
              <div className="mt-8 rounded-2xl border border-amber-200 bg-amber-50 p-5 text-amber-800">
                <h3 className="font-bold">
                  Official filing stages are temporarily unavailable
                </h3>
                <p className="mt-2 text-sm">
                  {lifecycleError}
                </p>
                <p className="mt-2 text-xs">
                  Published IPO information is displayed independently.
                </p>
              </div>
            )}

            {!isLoading &&
              !ipoError &&
              !lifecycleError &&
              total === 0 && (
                <div className="mt-8 rounded-2xl border border-slate-200 bg-white p-12 text-center shadow-sm">
                  <h3 className="text-lg font-bold text-slate-800">
                    No IPO found
                  </h3>

                  <p className="mt-2 text-sm text-slate-500">
                    Try another status, IPO type or company name.
                  </p>
                </div>
              )}
          </>
        )}

        <footer className="mt-14 border-t border-slate-200 py-7 text-center text-xs leading-6 text-slate-500">
          © Capital360IPO. Informational purposes only. Verify IPO
          information with official exchange and issuer documents.
          GMP is unofficial and speculative.
        </footer>
      </section>
    </main>
  );
}
