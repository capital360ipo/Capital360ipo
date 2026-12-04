import "server-only";

import { NextRequest, NextResponse } from "next/server";

import { supabaseAdmin } from "@/lib/supabase-admin";
import { requireApiRole } from "@/lib/require-api-role";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PAGE_SIZE_DEFAULT = 20;
const PAGE_SIZE_MAX = 50;

const DOCUMENT_TYPES = [
  "drhp",
  "udrhp_i",
  "draft_abridged_prospectus",
  "rhp",
  "prospectus",
  "addendum",
  "other",
] as const;

const DOCUMENT_STATUSES = [
  "unverified",
  "verified",
  "ambiguous",
  "conflict",
] as const;

const ISSUER_STATUSES = [
  "unverified",
  "verified",
  "conflict",
] as const;

const VALIDATION_STATUSES = [
  "unverified",
  "valid",
  "invalid",
  "conflict",
] as const;

function jsonResponse(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
    },
  });
}

function isAllowed<T extends readonly string[]>(
  value: string,
  allowed: T
): value is T[number] {
  return allowed.includes(value);
}

export async function GET(request: NextRequest) {
  try {
    // Only Owner and Admin can access this API.
    const auth = await requireApiRole([
      "owner",
      "admin",
    ]);

    if (!auth.authorized) {
      return auth.response;
    }

    const params = request.nextUrl.searchParams;

    const page = Number(params.get("page") || "1");
    const pageSize = Number(
      params.get("pageSize") || PAGE_SIZE_DEFAULT
    );

    if (
      !Number.isInteger(page) ||
      page < 1 ||
      page > 10000
    ) {
      return jsonResponse(
        { success: false, error: "Invalid page." },
        400
      );
    }

    if (
      !Number.isInteger(pageSize) ||
      pageSize < 1 ||
      pageSize > PAGE_SIZE_MAX
    ) {
      return jsonResponse(
        { success: false, error: "Invalid page size." },
        400
      );
    }

    const search = (
      params.get("search") || ""
    )
      .trim()
      .slice(0, 100)
      .replace(/[%_(),]/g, " ");

    const documentStatus =
      params.get("documentStatus") || "";

    const issuerStatus =
      params.get("issuerStatus") || "";

    const validationStatus =
      params.get("validationStatus") || "";

    const documentType =
      params.get("documentType") || "";

    if (
      documentStatus &&
      !isAllowed(documentStatus, DOCUMENT_STATUSES)
    ) {
      return jsonResponse(
        { success: false, error: "Invalid document status." },
        400
      );
    }

    if (
      issuerStatus &&
      !isAllowed(issuerStatus, ISSUER_STATUSES)
    ) {
      return jsonResponse(
        { success: false, error: "Invalid issuer status." },
        400
      );
    }

    if (
      validationStatus &&
      !isAllowed(validationStatus, VALIDATION_STATUSES)
    ) {
      return jsonResponse(
        { success: false, error: "Invalid validation status." },
        400
      );
    }

    if (
      documentType &&
      !isAllowed(documentType, DOCUMENT_TYPES)
    ) {
      return jsonResponse(
        { success: false, error: "Invalid document type." },
        400
      );
    }

    const from = (page - 1) * pageSize;
    const to = from + pageSize - 1;

    // Strict read-only query.
    // No INSERT, UPDATE, DELETE or RPC operations.

    let query = supabaseAdmin
      .from("ipo_source_evidence")
      .select(
        [
          "id",
          "queue_id",
          "source_name",
          "source_url",
          "evidence_type",
          "field_name",
          "field_value",
          "issuer_name",
          "is_official_source",
          "validation_status",
          "observed_at",
          "candidate_id",
          "document_type",
          "underlying_document_type",
          "document_classification_status",
          "issuer_identity_status",
          "detected_ipo_type",
          "classification_source_url",
          "created_at",
        ].join(","),
        { count: "exact" }
      )
      .eq("source_name", "SEBI")
      .order("created_at", {
        ascending: false,
      })
      .range(from, to);

    if (search) {
      query = query.ilike(
        "issuer_name",
        `%${search}%`
      );
    }

    if (documentStatus) {
      query = query.eq(
        "document_classification_status",
        documentStatus
      );
    }

    if (issuerStatus) {
      query = query.eq(
        "issuer_identity_status",
        issuerStatus
      );
    }

    if (validationStatus) {
      query = query.eq(
        "validation_status",
        validationStatus
      );
    }

    if (documentType) {
      query = query.eq(
        "document_type",
        documentType
      );
    }

    const { data, error, count } = await query;

    if (error) {
      console.error(
        "SEBI evidence review query failed:",
        error.message
      );

      return jsonResponse(
        {
          success: false,
          error: "Unable to load SEBI evidence records.",
        },
        500
      );
    }

    const records = data || [];
    const total = count ?? 0;

    return jsonResponse({
      success: true,
      mode: "READ_ONLY_SEBI_EVIDENCE_REVIEW",
      database_writes: false,
      database_updates: 0,
      database_inserts: 0,
      database_deletes: 0,
      page,
      page_size: pageSize,
      total_records: total,
      total_pages: Math.ceil(total / pageSize),
      returned_records: records.length,
      filters: {
        search,
        documentStatus,
        issuerStatus,
        validationStatus,
        documentType,
      },
      records,
    });
  } catch (error) {
    console.error(
      "SEBI evidence review API failed:",
      error
    );

    return jsonResponse(
      {
        success: false,
        error: "Internal server error.",
      },
      500
    );
  }
}
