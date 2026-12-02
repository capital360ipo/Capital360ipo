
import { NextRequest, NextResponse } from "next/server";
import { requireApiRole } from "@/lib/require-api-role";
import { createSupabaseServerClient } from "@/lib/supabase-server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PAGE_SIZE = 500;
const MAX_PAGES = 100;

type Candidate = {
  id: string;
  company_name: string;
  normalized_company_name: string | null;
  ipo_type: string | null;
  candidate_status: string;
  verification_status: string;
  confidence_score: number | null;
  matched_ipo_id: string | null;
  official_identifier: string | null;
  identity_key: string | null;
  identity_status: string;
};

type QueueRecord = {
  id: string;
  source_name: string;
  source_url: string | null;
  external_id: string | null;
  company_name: string;
  normalized_company_name: string | null;
  ipo_type: string | null;
  open_date: string | null;
  close_date: string | null;
  listing_date: string | null;
  detected_status: string | null;
  review_status: string;
  verification_status: string;
  confidence_score: number | null;
  name_similarity_score: number | null;
  candidate_id: string | null;
  raw_payload: unknown;
};

type MasterIPO = {
  id: string;
  company_name: string;
  ipo_type: string | null;
  drhp_filed_date: string | null;
  open_date: string | null;
  close_date: string | null;
  listing_date: string | null;
  status: string;
  publication_status: string;
  source: string | null;
  source_url: string | null;
};

type Evidence = {
  queueId: string;
  source: string;
  sourceUrl: string | null;
  externalId: string | null;
  companyName: string;
  ipoType: string | null;
  openDate: string | null;
  closeDate: string | null;
  listingDate: string | null;
  detectedStatus: string | null;
  verificationStatus: string;
  symbol: string | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeName(value: string | null | undefined): string {
  return (value || "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/\b(private|public|limited|ltd|pvt|incorporated|inc)\b/g, " ")
    .replace(/[^a-z0-9]/g, "")
    .trim();
}

function normalizeType(value: string | null | undefined): string {
  const text = (value || "").toLowerCase().replace(/[^a-z]/g, "");

  if (text.includes("sme") || text === "sm" || text === "st") {
    return "SME";
  }

  if (
    text.includes("mainboard") ||
    text === "equity" ||
    text === "eq"
  ) {
    return "MAINBOARD";
  }

  return "UNKNOWN";
}

function getRawText(
  payload: unknown,
  keys: string[]
): string | null {
  if (!isRecord(payload)) return null;

  for (const key of keys) {
    const value = payload[key];

    if (typeof value === "string" || typeof value === "number") {
      const result = String(value).trim();
      if (result && result !== "-") return result;
    }
  }

  return null;
}

function getSymbol(payload: unknown): string | null {
  return getRawText(payload, [
    "symbol",
    "Symbol",
    "htmSym",
    "securitySymbol",
    "scrip",
  ]);
}

function similarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;

  const aTokens = new Set(a.match(/[a-z0-9]+/g) || []);
  const bTokens = new Set(b.match(/[a-z0-9]+/g) || []);

  if (!aTokens.size || !bTokens.size) return 0;

  let common = 0;

  for (const token of aTokens) {
    if (bTokens.has(token)) common++;
  }

  const jaccard = common / (aTokens.size + bTokens.size - common);
  const dice = (2 * common) / (aTokens.size + bTokens.size);

  return Math.max(jaccard, dice);
}

function validDate(value: string | null | undefined): string | null {
  if (!value) return null;

  const match = value.slice(0, 10).match(/^(\d{4})-(\d{2})-(\d{2})$/);

  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  const date = new Date(Date.UTC(year, month - 1, day));

  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }

  return `${match[1]}-${match[2]}-${match[3]}`;
}

function compareMatch(
  candidate: Candidate,
  master: MasterIPO,
  evidence: Evidence | null
) {
  const candidateName = normalizeName(
    candidate.normalized_company_name || candidate.company_name
  );

  const masterName = normalizeName(master.company_name);
  const nameScore = similarity(candidateName, masterName);

  let score = Math.round(nameScore * 45);
  const reasons: string[] = [];
  const conflicts: string[] = [];

  if (candidateName === masterName && candidateName) {
    reasons.push("EXACT_COMPANY_NAME");
  } else if (nameScore >= 0.8) {
    reasons.push("HIGH_NAME_SIMILARITY");
  }

  const candidateType = normalizeType(
    evidence?.ipoType || candidate.ipo_type
  );
  const masterType = normalizeType(master.ipo_type);

  if (
    candidateType !== "UNKNOWN" &&
    masterType !== "UNKNOWN"
  ) {
    if (candidateType === masterType) {
      score += 15;
      reasons.push("IPO_TYPE_MATCH");
    } else {
      conflicts.push("IPO_TYPE_CONFLICT");
    }
  }

  const dateChecks = [
    {
      name: "OPEN_DATE",
      candidate: validDate(evidence?.openDate),
      master: validDate(master.open_date),
      weight: 12,
    },
    {
      name: "CLOSE_DATE",
      candidate: validDate(evidence?.closeDate),
      master: validDate(master.close_date),
      weight: 12,
    },
    {
      name: "LISTING_DATE",
      candidate: validDate(evidence?.listingDate),
      master: validDate(master.listing_date),
      weight: 16,
    },
  ];

  for (const check of dateChecks) {
    if (!check.candidate || !check.master) continue;

    if (check.candidate === check.master) {
      score += check.weight;
      reasons.push(`${check.name}_MATCH`);
    } else {
      conflicts.push(`${check.name}_CONFLICT`);
    }
  }

  const cappedScore = Math.min(100, score);

  let classification = "WEAK_MATCH";

  if (conflicts.length > 0) {
    classification = "CONFLICT";
  } else if (cappedScore >= 85) {
    classification = "STRONG_MATCH";
  } else if (cappedScore >= 65) {
    classification = "PROBABLE_MATCH";
  }

  return {
    masterId: master.id,
    masterName: master.company_name,
    masterType: master.ipo_type,
    masterOpenDate: master.open_date,
    masterCloseDate: master.close_date,
    masterListingDate: master.listing_date,
    publicationStatus: master.publication_status,
    masterSource: master.source,
    score: cappedScore,
    classification,
    reasons,
    conflicts,
    evidenceSource: evidence?.source || null,
    evidenceQueueId: evidence?.queueId || null,
    evidenceSymbol: evidence?.symbol || null,
  };
}

async function fetchCandidates(supabase: Awaited<ReturnType<typeof createSupabaseServerClient>>) {
  const records: Candidate[] = [];
  let pagesRead = 0;
  let exactCount: number | null = null;
  let capped = false;

  for (let page = 0; page < MAX_PAGES; page++) {
    const from = page * PAGE_SIZE;
    const to = from + PAGE_SIZE - 1;

    const result = await supabase
      .from("ipo_candidates")
      .select(
        "id, company_name, normalized_company_name, ipo_type, candidate_status, verification_status, confidence_score, matched_ipo_id, official_identifier, identity_key, identity_status",
        page === 0 ? { count: "exact" } : undefined
      )
      .order("id", { ascending: true })
      .range(from, to);

    if (result.error) {
      throw new Error(`Candidate read failed: ${result.error.message}`);
    }

    if (page === 0 && typeof result.count === "number") {
      exactCount = result.count;
    }

    const rows = (result.data || []) as Candidate[];
    records.push(...rows);
    pagesRead++;

    if (rows.length < PAGE_SIZE) break;
    if (page === MAX_PAGES - 1) capped = true;
  }

  return { records, pagesRead, exactCount, capped };
}

async function fetchQueue(supabase: Awaited<ReturnType<typeof createSupabaseServerClient>>) {
  const records: QueueRecord[] = [];
  let pagesRead = 0;
  let exactCount: number | null = null;
  let capped = false;

  for (let page = 0; page < MAX_PAGES; page++) {
    const from = page * PAGE_SIZE;
    const to = from + PAGE_SIZE - 1;

    const result = await supabase
      .from("ipo_import_queue")
      .select(
        "id, source_name, source_url, external_id, company_name, normalized_company_name, ipo_type, open_date, close_date, listing_date, detected_status, review_status, verification_status, confidence_score, name_similarity_score, candidate_id, raw_payload",
        page === 0 ? { count: "exact" } : undefined
      )
      .order("id", { ascending: true })
      .range(from, to);

    if (result.error) {
      throw new Error(`Queue read failed: ${result.error.message}`);
    }

    if (page === 0 && typeof result.count === "number") {
      exactCount = result.count;
    }

    const rows = (result.data || []) as QueueRecord[];
    records.push(...rows);
    pagesRead++;

    if (rows.length < PAGE_SIZE) break;
    if (page === MAX_PAGES - 1) capped = true;
  }

  return { records, pagesRead, exactCount, capped };
}

async function fetchMaster(supabase: Awaited<ReturnType<typeof createSupabaseServerClient>>) {
  const records: MasterIPO[] = [];
  let pagesRead = 0;
  let exactCount: number | null = null;
  let capped = false;

  for (let page = 0; page < MAX_PAGES; page++) {
    const from = page * PAGE_SIZE;
    const to = from + PAGE_SIZE - 1;

    const result = await supabase
      .from("ipo_master")
      .select(
        "id, company_name, ipo_type, drhp_filed_date, open_date, close_date, listing_date, status, publication_status, source, source_url",
        page === 0 ? { count: "exact" } : undefined
      )
      .order("id", { ascending: true })
      .range(from, to);

    if (result.error) {
      throw new Error(`IPO Master read failed: ${result.error.message}`);
    }

    if (page === 0 && typeof result.count === "number") {
      exactCount = result.count;
    }

    const rows = (result.data || []) as MasterIPO[];
    records.push(...rows);
    pagesRead++;

    if (rows.length < PAGE_SIZE) break;
    if (page === MAX_PAGES - 1) capped = true;
  }

  return { records, pagesRead, exactCount, capped };
}

function toEvidence(queue: QueueRecord): Evidence {
  return {
    queueId: queue.id,
    source: queue.source_name,
    sourceUrl: queue.source_url,
    externalId: queue.external_id,
    companyName: queue.company_name,
    ipoType: queue.ipo_type,
    openDate: queue.open_date,
    closeDate: queue.close_date,
    listingDate: queue.listing_date,
    detectedStatus: queue.detected_status,
    verificationStatus: queue.verification_status,
    symbol: getSymbol(queue.raw_payload),
  };
}

function buildCandidateReports(
  candidates: Candidate[],
  queue: QueueRecord[],
  masters: MasterIPO[]
) {
  const queueByCandidate = new Map<string, QueueRecord[]>();

  for (const record of queue) {
    if (!record.candidate_id) continue;

    const list = queueByCandidate.get(record.candidate_id) || [];
    list.push(record);
    queueByCandidate.set(record.candidate_id, list);
  }

  const reports = candidates.map((candidate) => {
    const linkedQueue = queueByCandidate.get(candidate.id) || [];
    const evidence = linkedQueue.map(toEvidence);

    const possibleMatches = masters
      .map((master) => {
        const comparisons = evidence.length
          ? evidence.map((item) => compareMatch(candidate, master, item))
          : [compareMatch(candidate, master, null)];

        comparisons.sort((a, b) => b.score - a.score);

        return comparisons[0];
      })
      .sort((a, b) => b.score - a.score);

    const topMatches = possibleMatches.slice(0, 5);
    const best = topMatches[0] || null;
    const second = topMatches[1] || null;

    const existingMaster = candidate.matched_ipo_id
      ? masters.find((item) => item.id === candidate.matched_ipo_id) || null
      : null;

    const ambiguous =
      Boolean(best && second) &&
      best!.score === second!.score &&
      best!.score >= 65;

    let recommendation = "NO_MATCH";

    if (best?.classification === "CONFLICT") {
      recommendation = "REVIEW_CONFLICT";
    } else if (ambiguous) {
      recommendation = "MANUAL_REVIEW_AMBIGUOUS";
    } else if (best?.classification === "STRONG_MATCH") {
      recommendation = candidate.matched_ipo_id === best.masterId
        ? "EXISTING_LINK_CONFIRMED_BY_DRY_RUN"
        : "SUGGEST_STRONG_MATCH";
    } else if (best?.classification === "PROBABLE_MATCH") {
      recommendation = "MANUAL_REVIEW_PROBABLE";
    }

    return {
      candidate: {
        id: candidate.id,
        companyName: candidate.company_name,
        normalizedName: candidate.normalized_company_name,
        ipoType: candidate.ipo_type,
        candidateStatus: candidate.candidate_status,
        verificationStatus: candidate.verification_status,
        confidenceScore: candidate.confidence_score,
        identityStatus: candidate.identity_status,
        officialIdentifier: candidate.official_identifier,
        identityKey: candidate.identity_key,
        matchedIpoId: candidate.matched_ipo_id,
      },
      evidence: {
        recordCount: evidence.length,
        sources: [...new Set(evidence.map((item) => item.source))],
        records: evidence,
      },
      existingMaster: existingMaster
        ? {
            id: existingMaster.id,
            companyName: existingMaster.company_name,
            publicationStatus: existingMaster.publication_status,
          }
        : null,
      recommendation,
      ambiguous,
      bestMatch: best,
      possibleMatches: topMatches,
    };
  });

  const counts = {
    candidatesChecked: reports.length,
    existingLinks: reports.filter(
      (item) => Boolean(item.candidate.matchedIpoId)
    ).length,
    strongSuggestions: reports.filter(
      (item) => item.recommendation === "SUGGEST_STRONG_MATCH"
    ).length,
    probableSuggestions: reports.filter(
      (item) => item.recommendation === "MANUAL_REVIEW_PROBABLE"
    ).length,
    conflicts: reports.filter(
      (item) => item.recommendation === "REVIEW_CONFLICT"
    ).length,
    ambiguous: reports.filter((item) => item.ambiguous).length,
    noMatch: reports.filter(
      (item) => item.recommendation === "NO_MATCH"
    ).length,
  };

  return { reports, counts };
}

function buildQueueDiagnostics(queue: QueueRecord[]) {
  const linked = queue.filter((item) => Boolean(item.candidate_id));
  const unlinked = queue.filter((item) => !item.candidate_id);

  const sourceCounts: Record<string, number> = {};

  for (const item of queue) {
    sourceCounts[item.source_name] =
      (sourceCounts[item.source_name] || 0) + 1;
  }

  return {
    totalRecords: queue.length,
    linkedRecords: linked.length,
    unlinkedRecords: unlinked.length,
    sourceCounts,
    unlinkedSamples: unlinked.slice(0, 20).map((item) => ({
      id: item.id,
      companyName: item.company_name,
      source: item.source_name,
      detectedStatus: item.detected_status,
      reviewStatus: item.review_status,
    })),
  };
}

export async function GET(request: NextRequest) {
  try {
    const origin = request.headers.get("origin");
    const fetchSite = request.headers.get("sec-fetch-site");

    if (
      (origin && origin !== request.nextUrl.origin) ||
      (!origin && fetchSite !== "same-origin")
    ) {
      return NextResponse.json(
        { success: false, error: "Invalid request origin." },
        { status: 403 }
      );
    }

    const auth = await requireApiRole(["owner", "admin"]);

    if (!auth.authorized) {
      return auth.response;
    }

    const supabase = await createSupabaseServerClient();

    const [candidateResult, queueResult, masterResult] =
      await Promise.all([
        fetchCandidates(supabase),
        fetchQueue(supabase),
        fetchMaster(supabase),
      ]);

    const { reports, counts } = buildCandidateReports(
      candidateResult.records,
      queueResult.records,
      masterResult.records
    );

    const summary = {
      candidatePagination: {
        pagesRead: candidateResult.pagesRead,
        exactCount: candidateResult.exactCount,
        rowsRead: candidateResult.records.length,
        capped: candidateResult.capped,
      },
      queuePagination: {
        pagesRead: queueResult.pagesRead,
        exactCount: queueResult.exactCount,
        rowsRead: queueResult.records.length,
        capped: queueResult.capped,
      },
      masterPagination: {
        pagesRead: masterResult.pagesRead,
        exactCount: masterResult.exactCount,
        rowsRead: masterResult.records.length,
        capped: masterResult.capped,
      },
    };

    const incompleteRead =
      candidateResult.capped ||
      queueResult.capped ||
      masterResult.capped;

    return NextResponse.json(
      {
        success: true,
        mode: "READ_ONLY_IPO_MATCHING_ENGINE_DRY_RUN",
        generatedAt: new Date().toISOString(),
        matchingRules: {
          companyNameMaximumScore: 45,
          ipoTypeMaximumScore: 15,
          openDateMaximumScore: 12,
          closeDateMaximumScore: 12,
          listingDateMaximumScore: 16,
          strongMatchMinimumScore: 85,
          probableMatchMinimumScore: 65,
          automaticLinking: false,
          automaticApproval: false,
          automaticPublication: false,
        },
        summary: {
          ...counts,
          candidatesWithEvidence: reports.filter(
            (item) => item.evidence.recordCount > 0
          ).length,
          candidatesWithoutEvidence: reports.filter(
            (item) => item.evidence.recordCount === 0
          ).length,
          masterRecordsChecked: masterResult.records.length,
          incompleteRead,
        },
        queueDiagnostics: buildQueueDiagnostics(queueResult.records),
        pagination: summary,
        reports: reports.slice(0, 200),
        safety: {
          databaseAccess: "READ_ONLY",
          databaseWrites: false,
          inserted: 0,
          updated: 0,
          deleted: 0,
          autoLinked: 0,
          evidenceCreated: 0,
          approvalsChanged: 0,
          verificationChanged: 0,
          ipoLifecycleChanged: 0,
          publicListingsChanged: 0,
        },
      },
      {
        headers: {
          "Cache-Control": "no-store",
        },
      }
    );
  } catch (error) {
    console.error("IPO matching dry-run error:", error);

    return NextResponse.json(
      {
        success: false,
        mode: "READ_ONLY_IPO_MATCHING_ENGINE_DRY_RUN",
        error:
          error instanceof Error
            ? error.message
            : "Unknown IPO matching error.",
        safety: {
          databaseAccess: "READ_ONLY",
          databaseWrites: false,
          inserted: 0,
          updated: 0,
          deleted: 0,
        },
      },
      { status: 500 }
    );
  }
}
