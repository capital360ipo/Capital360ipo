
export default function EvidenceReviewPage() {
  return (
    <main className="min-h-screen bg-slate-950 p-4 text-white sm:p-6">
      <div className="mx-auto max-w-7xl space-y-6">

        {/* Header */}
        <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
          <div>
            <p className="text-sm font-medium text-blue-400">
              CAPITAL360IPO / AUTOMATION
            </p>
            <h1 className="mt-2 text-2xl font-bold sm:text-3xl">
              SEBI Evidence Review
            </h1>
            <p className="mt-2 text-sm text-slate-400">
              Review official IPO documents, issuer identity and IPO classification.
            </p>
          </div>

          <div className="rounded-xl border border-blue-500/30 bg-blue-500/10 px-4 py-3">
            <p className="text-xs text-blue-300">Review Workspace</p>
            <p className="mt-1 font-semibold">Manual Verification</p>
          </div>
        </div>

        {/* Summary cards */}
        <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <SummaryCard
            title="Total Evidence"
            value="68"
            description="Existing database records"
          />
          <SummaryCard
            title="Classification Pending"
            value="68"
            description="Document type not verified"
          />
          <SummaryCard
            title="Issuer Verified"
            value="0"
            description="Official identity verification"
          />
          <SummaryCard
            title="Officially Verified"
            value="0"
            description="Document verification"
          />
        </section>

        {/* Workflow */}
        <section className="rounded-2xl border border-slate-800 bg-slate-900 p-5">
          <h2 className="text-lg font-semibold">
            Verification Workflow
          </h2>

          <div className="mt-5 grid grid-cols-1 gap-3 md:grid-cols-3">
            <WorkflowCard
              number="01"
              title="Document Classification"
              description="DRHP, UDRHP-I, Draft Abridged Prospectus, RHP, Addendum or Other."
            />
            <WorkflowCard
              number="02"
              title="Issuer Identity"
              description="Verify whether the document belongs to the actual IPO issuer."
            />
            <WorkflowCard
              number="03"
              title="IPO Type Verification"
              description="Verify Mainboard or SME using official evidence."
            />
          </div>
        </section>

        {/* Filters */}
        <section className="rounded-2xl border border-slate-800 bg-slate-900 p-5">
          <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
            <div>
              <h2 className="text-lg font-semibold">Evidence Records</h2>
              <p className="mt-1 text-sm text-slate-400">
                Search and review collected SEBI evidence.
              </p>
            </div>
            <span className="w-fit rounded-lg bg-amber-500/10 px-3 py-2 text-xs font-medium text-amber-300">
              Database connection pending
            </span>
          </div>

          <div className="mt-5 grid grid-cols-1 gap-3 md:grid-cols-3">
            <input
              type="search"
              placeholder="Search company or issuer..."
              disabled
              className="rounded-xl border border-slate-700 bg-slate-950 px-4 py-3 text-sm text-white placeholder:text-slate-500 disabled:opacity-60"
            />

            <select
              disabled
              className="rounded-xl border border-slate-700 bg-slate-950 px-4 py-3 text-sm text-slate-400 disabled:opacity-60"
              defaultValue=""
            >
              <option value="">All document types</option>
              <option value="drhp">DRHP</option>
              <option value="udrhp_i">UDRHP-I</option>
              <option value="draft_abridged_prospectus">
                Draft Abridged Prospectus
              </option>
              <option value="rhp">RHP</option>
              <option value="addendum">Addendum</option>
              <option value="other">Other</option>
            </select>

            <select
              disabled
              className="rounded-xl border border-slate-700 bg-slate-950 px-4 py-3 text-sm text-slate-400 disabled:opacity-60"
              defaultValue=""
            >
              <option value="">All review statuses</option>
              <option value="unverified">Unverified</option>
              <option value="verified">Verified</option>
              <option value="ambiguous">Ambiguous</option>
              <option value="conflict">Conflict</option>
            </select>
          </div>

          <div className="mt-6 rounded-xl border border-dashed border-slate-700 bg-slate-950/70 px-5 py-10 text-center">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-blue-500/10 text-2xl text-blue-400">
              ◈
            </div>
            <h3 className="mt-4 font-semibold">
              Evidence records will appear here
            </h3>
            <p className="mx-auto mt-2 max-w-lg text-sm leading-6 text-slate-400">
              The live Supabase connection will be added in the next step.
              No existing evidence has been modified.
            </p>
          </div>
        </section>

        {/* Safety notice */}
        <section className="rounded-xl border border-emerald-800/50 bg-emerald-950/20 p-4">
          <p className="text-sm font-semibold text-emerald-300">
            Verification Safety Rules
          </p>
          <ul className="mt-3 space-y-2 text-sm text-slate-300">
            <li>• Document classification and issuer identity are separate.</li>
            <li>• IPO type requires independent official evidence.</li>
            <li>• Unverified evidence cannot be automatically published.</li>
            <li>• Final approval remains with Owner/Admin.</li>
          </ul>
        </section>

      </div>
    </main>
  );
}

function SummaryCard({
  title,
  value,
  description,
}: {
  title: string;
  value: string;
  description: string;
}) {
  return (
    <div className="rounded-2xl border border-slate-800 bg-slate-900 p-5">
      <p className="text-sm text-slate-400">{title}</p>
      <p className="mt-3 text-3xl font-bold tracking-tight">{value}</p>
      <p className="mt-2 text-xs text-slate-500">{description}</p>
    </div>
  );
}

function WorkflowCard({
  number,
  title,
  description,
}: {
  number: string;
  title: string;
  description: string;
}) {
  return (
    <div className="rounded-xl border border-slate-800 bg-slate-950 p-4">
      <span className="text-sm font-bold text-blue-400">{number}</span>
      <h3 className="mt-3 font-semibold">{title}</h3>
      <p className="mt-2 text-sm leading-6 text-slate-400">
        {description}
      </p>
    </div>
  );
}
