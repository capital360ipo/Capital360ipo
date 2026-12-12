// GET /api/automation/nse-board-verify
//
// READ-ONLY report: compares pending SEBI rows in ipo_import_queue with the
// official NSE Public Issue Advertisement CSV and proposes a board (Mainboard/SME).
//
// This route never writes to the database. It performs no INSERT, UPDATE,
// DELETE or UPSERT, changes no ipo_type, publishes nothing and verifies nothing.
// An NSE board match is NOT SEBI PDF verification.

import { NextRequest, NextResponse } from "next/server";
import {
  fetchPublicIssueAdsCsv,
  toRecords,
  type PublicIssueAd,
} from "@/lib/nsePublicIssueAds";
import { createSupabaseServerClient } from "@/lib/supabase-server";
import { supabaseAdmin } from "@/lib/supabase-admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 30; // seconds (Vercel function limit for this route)

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/** Exact value stored in ipo_import_queue.source_name for SEBI rows. Confirm with:
 *  select distinct source_name from ipo_import_queue;  */
const SEBI_SOURCE_NAME = "SEBI";
const PENDING_VERIFICATION = "unverified";
const ALLOWED_ROLES = new Set(["owner", "admin"]);

const PAGE_SIZE = 1000;       // Supabase/PostgREST default max rows per request
const MAX_QUEUE_ROWS = 5000;  // hard cap per run; reported as truncated if reached
const NSE_TIMEOUT_MS = 15_000;
const FUZZY_THRESHOLD = 0.6;  // Dice similarity on core name; suggestions only
const MAX_SUGGESTIONS = 3;

/** Every column here exists in the supplied ipo_import_queue schema. */
const QUEUE_COLUMNS =
  "id, source_name, company_name, ipo_type, detected_status, review_status, verification_status, drhp_filed_date";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
} as const;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface QueueRow {
  id: string | number;
  source_name: string | null;
  company_name: string | null;
  ipo_type: string | null;
  detected_status: string | null;
  review_status: string | null;
  verification_status: string | null;
  drhp_filed_date: string | null;
}

type ProposedIpoType = "Mainboard" | "SME";

type ConflictType =
  | "MULTIPLE_NSE_RECORDS"
  | "NSE_BOARD_UNKNOWN"
  | "DUPLICATE_QUEUE_ROWS"
  | "EXISTING_IPO_TYPE_DISAGREES"
  | "EXISTING_IPO_TYPE_UNRECOGNIZED";

interface NseCandidate {
  nseCompanyName: string;
  nseIssueType: string;
  nseBoard: PublicIssueAd["board"];
  nseBoardRaw: string;
  proposedIpoType: ProposedIpoType | null;
  draftOfferDocDate: string;
}

interface QueueSummary {
  queueId: string | number;
  companyName: string | null;
  currentIpoType: string | null;
  detectedStatus: string | null;
  reviewStatus: string | null;
  drhpFiledDate: string | null;
  verificationStatus: string;
  verificationStatusRaw: string | null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function jsonError(status: number, error: string) {
  return NextResponse.json(
    { success: false, mode: "READ_ONLY", databaseChanges: false, error },
    { status, headers: NO_STORE_HEADERS }
  );
}

/** Lower-cases, strips accents and punctuation, unifies "ltd"/"pvt", splits into words. */
function nameTokens(value: string): string[] {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/\./g, "") // "Ltd." -> "ltd", "A.B.C." -> "abc"
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean)
    .map((t) => (t === "ltd" ? "limited" : t === "pvt" ? "private" : t));
}

/** Exact key: legal words ("limited", "private") are KEPT, so
 *  "X Private Limited" and "X Limited" are NOT treated as exact matches. */
function exactKey(value: string): string {
  return nameTokens(value).join("");
}

/** Core name for fuzzy suggestions only: legal-form words removed. */
function coreKey(value: string): string {
  return nameTokens(value)
    .filter((t) => t !== "limited" && t !== "private")
    .join("");
}

/** Sørensen–Dice coefficient on character bigrams (0..1). */
function diceSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const bigrams = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) {
    const g = a.slice(i, i + 2);
    bigrams.set(g, (bigrams.get(g) ?? 0) + 1);
  }
  let overlap = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const g = b.slice(i, i + 2);
    const n = bigrams.get(g) ?? 0;
    if (n > 0) {
      bigrams.set(g, n - 1);
      overlap++;
    }
  }
  return (2 * overlap) / (a.length - 1 + (b.length - 1));
}

function toProposedIpoType(board: PublicIssueAd["board"]): ProposedIpoType | null {
  if (board === "MAINBOARD") return "Mainboard";
  if (board === "SME") return "SME";
  return null; // UNKNOWN boards are never classified
}

/** Normalises the existing ipo_type for comparison only. Unrecognised -> "UNRECOGNIZED". */
function normalizeExistingIpoType(value: string | null): ProposedIpoType | "UNRECOGNIZED" | null {
  if (value === null || value.trim() === "") return null;
  const v = value.toLowerCase().replace(/[^a-z]/g, "");
  if (v === "mainboard" || v === "main") return "Mainboard";
  if (v === "sme" || v === "smeboard" || v === "smeemerge" || v === "emerge") return "SME";
  return "UNRECOGNIZED";
}

function displayVerification(raw: string | null): string {
  return (raw ?? "").trim().toLowerCase() === PENDING_VERIFICATION
    ? "NOT VERIFIED"
    : `UNEXPECTED (${raw ?? "null"})`;
}

function toCandidate(r: PublicIssueAd): NseCandidate {
  return {
    nseCompanyName: r.companyName,
    nseIssueType: r.issueType,
    nseBoard: r.board,
    nseBoardRaw: r.boardRaw,
    proposedIpoType: toProposedIpoType(r.board),
    draftOfferDocDate: r.draftOfferDocDate,
  };
}

function toQueueSummary(row: QueueRow): QueueSummary {
  return {
    queueId: row.id,
    companyName: row.company_name,
    currentIpoType: row.ipo_type,
    detectedStatus: row.detected_status,
    reviewStatus: row.review_status,
    drhpFiledDate: row.drhp_filed_date,
    verificationStatus: displayVerification(row.verification_status),
    verificationStatusRaw: row.verification_status,
  };
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Route
// ---------------------------------------------------------------------------

export async function GET(_req: NextRequest) {
  // 1. Authenticate (cookie session via the user-scoped server client)
  let userId: string;
  try {
    const supabase = await createSupabaseServerClient();
    const { data, error } = await supabase.auth.getUser();
    if (error || !data.user) return jsonError(401, "Authentication required.");
    userId = data.user.id;
  } catch (e) {
    console.error("[nse-board-verify] auth check failed:", e);
    return jsonError(500, "Authentication check failed.");
  }

  // 2. Authorise: owner/admin only (same pattern as the existing project code)
  const { data: profile, error: profileError } = await supabaseAdmin
    .from("profiles")
    .select("role")
    .eq("id", userId)
    .maybeSingle();

  if (profileError) {
    console.error("[nse-board-verify] profile read failed:", profileError.message);
    return jsonError(500, "Could not read user role.");
  }
  const role = typeof profile?.role === "string" ? profile.role : "";
  if (!ALLOWED_ROLES.has(role)) return jsonError(403, "Access denied.");

  // 3. Fetch the official NSE CSV through the existing helper
  let nseAll: PublicIssueAd[];
  try {
    const csv = await withTimeout(fetchPublicIssueAdsCsv(), NSE_TIMEOUT_MS, "NSE CSV fetch");
    nseAll = toRecords(csv);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error("[nse-board-verify] NSE fetch failed:", msg);
    return jsonError(502, `NSE data unavailable: ${msg}`);
  }

  const nseIpo = nseAll.filter((r) => r.issueType.trim().toUpperCase() === "IPO");
  const nseExcludedNonIpo = nseAll.length - nseIpo.length;
  const nseUnknownBoardValues = [
    ...new Set(nseIpo.filter((r) => r.board === "UNKNOWN").map((r) => r.boardRaw)),
  ];

  // Index NSE IPO rows by exact key (unknown boards kept so they surface as conflicts)
  const nseByExactKey = new Map<string, PublicIssueAd[]>();
  for (const r of nseIpo) {
    const k = exactKey(r.companyName);
    if (!k) continue;
    const list = nseByExactKey.get(k) ?? [];
    list.push(r);
    nseByExactKey.set(k, list);
  }
  const nseCore = nseIpo.map((r) => ({ record: r, core: coreKey(r.companyName) }));

  // 4. Read pending SEBI rows (paginated, SELECT only)
  const queueRows: QueueRow[] = [];
  let truncated = false;
  for (let from = 0; from < MAX_QUEUE_ROWS; from += PAGE_SIZE) {
    const to = Math.min(from + PAGE_SIZE, MAX_QUEUE_ROWS) - 1;
    const { data, error } = await supabaseAdmin
      .from("ipo_import_queue")
      .select(QUEUE_COLUMNS)
      .eq("source_name", SEBI_SOURCE_NAME)
      .eq("verification_status", PENDING_VERIFICATION)
      .order("id", { ascending: true })
      .range(from, to);

    if (error) {
      console.error("[nse-board-verify] queue read failed:", error.message);
      return jsonError(500, "Could not read ipo_import_queue.");
    }
    const page = (data ?? []) as unknown as QueueRow[];
    queueRows.push(...page);
    if (page.length < to - from + 1) break;
    if (from + PAGE_SIZE >= MAX_QUEUE_ROWS) truncated = true;
  }

  // 5. Match
  const exactMatches: Array<Record<string, unknown>> = [];
  const possibleMatches: Array<Record<string, unknown>> = [];
  const unmatched: Array<Record<string, unknown>> = [];
  const conflicts: Array<Record<string, unknown>> = [];

  const tentativeExact: Array<{ row: QueueRow; key: string; nse: PublicIssueAd }> = [];

  for (const row of queueRows) {
    const name = row.company_name ?? "";
    const key = exactKey(name);

    if (!key) {
      unmatched.push({ ...toQueueSummary(row), reason: "SEBI company name is empty." });
      continue;
    }

    const hits = nseByExactKey.get(key) ?? [];

    if (hits.length > 1) {
      conflicts.push({
        ...toQueueSummary(row),
        conflictType: "MULTIPLE_NSE_RECORDS" satisfies ConflictType,
        reason: "More than one NSE IPO record has the same normalized name.",
        nseCandidates: hits.map(toCandidate),
      });
      continue;
    }

    if (hits.length === 1) {
      tentativeExact.push({ row, key, nse: hits[0] });
      continue;
    }

    // No exact match: fuzzy suggestions only, never accepted automatically
    const core = coreKey(name);
    const suggestions = nseCore
      .map(({ record, core: c }) => ({ record, score: diceSimilarity(core, c) }))
      .filter((s) => s.score >= FUZZY_THRESHOLD)
      .sort((a, b) => b.score - a.score)
      .slice(0, MAX_SUGGESTIONS)
      .map((s) => ({ ...toCandidate(s.record), nameSimilarity: Number(s.score.toFixed(3)) }));

    if (suggestions.length > 0) {
      possibleMatches.push({
        ...toQueueSummary(row),
        result: "POSSIBLE_MATCH_REQUIRES_MANUAL_CONFIRMATION",
        note: "Similar names may be different legal issuers. Do not accept without checking the offer document.",
        suggestions,
      });
    } else {
      unmatched.push({ ...toQueueSummary(row), reason: "No exact or similar NSE IPO record found." });
    }
  }

  // Same NSE record matched by several queue rows -> duplicates in the queue
  const rowsPerKey = new Map<string, number>();
  for (const t of tentativeExact) rowsPerKey.set(t.key, (rowsPerKey.get(t.key) ?? 0) + 1);

  for (const { row, key, nse } of tentativeExact) {
    const base = { ...toQueueSummary(row), nseCandidates: [toCandidate(nse)] };
    const proposed = toProposedIpoType(nse.board);
    const existing = normalizeExistingIpoType(row.ipo_type);

    if ((rowsPerKey.get(key) ?? 0) > 1) {
      conflicts.push({
        ...base,
        conflictType: "DUPLICATE_QUEUE_ROWS" satisfies ConflictType,
        reason: "Several pending queue rows match the same NSE record.",
      });
    } else if (proposed === null) {
      conflicts.push({
        ...base,
        conflictType: "NSE_BOARD_UNKNOWN" satisfies ConflictType,
        reason: `NSE board value "${nse.boardRaw}" is not recognized; not classified.`,
      });
    } else if (existing === "UNRECOGNIZED") {
      conflicts.push({
        ...base,
        conflictType: "EXISTING_IPO_TYPE_UNRECOGNIZED" satisfies ConflictType,
        reason: `Existing ipo_type "${row.ipo_type}" is not a recognized value.`,
      });
    } else if (existing !== null && existing !== proposed) {
      conflicts.push({
        ...base,
        conflictType: "EXISTING_IPO_TYPE_DISAGREES" satisfies ConflictType,
        reason: `Existing ipo_type "${row.ipo_type}" differs from NSE board "${nse.boardRaw}".`,
      });
    } else {
      exactMatches.push({
        ...toQueueSummary(row),
        result: "EXACT_NAME_MATCH_PROPOSAL_ONLY",
        nseCompanyName: nse.companyName,
        nseBoard: nse.board,
        nseBoardRaw: nse.boardRaw,
        proposedIpoType: proposed,
        draftOfferDocDate: nse.draftOfferDocDate,
        existingIpoTypeAgrees: existing === proposed ? true : null, // null = ipo_type empty
      });
    }
  }

  const warnings: string[] = [];
  if (queueRows.length === 0) {
    warnings.push(
      `No rows found with source_name = "${SEBI_SOURCE_NAME}" and verification_status = "${PENDING_VERIFICATION}". Check the exact source_name value.`
    );
  }
  if (truncated) warnings.push(`Only the first ${MAX_QUEUE_ROWS} pending rows were checked.`);
  if (nseUnknownBoardValues.length > 0) {
    warnings.push(`NSE returned unrecognized board values: ${nseUnknownBoardValues.join(", ")}`);
  }

  // 6. Report only — no database writes anywhere in this route
  return NextResponse.json(
    {
      success: true,
      mode: "READ_ONLY",
      databaseChanges: false,
      disclaimer:
        "NSE board matching is a proposal only. It is not SEBI PDF verification and does not approve, publish or change any IPO record.",
      source: "https://www.nseindia.in/api/public-issue-advertisement?csv=true",
      fetchedAt: new Date().toISOString(),
      summary: {
        nseTotalRecords: nseAll.length,
        nseIpoRecords: nseIpo.length,
        nseExcludedNonIpo,
        nseUnknownBoardRecords: nseIpo.filter((r) => r.board === "UNKNOWN").length,
        sebiPendingRecordsRead: queueRows.length,
        truncated,
        exactMatches: exactMatches.length,
        possibleMatches: possibleMatches.length,
        unmatched: unmatched.length,
        conflicts: conflicts.length,
      },
      warnings,
      exactMatches,
      possibleMatches,
      unmatched,
      conflicts,
    },
    { status: 200, headers: NO_STORE_HEADERS }
  );
}
