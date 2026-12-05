
import "server-only";

import { NextRequest, NextResponse } from "next/server";
import { collectSebiListings } from "@/lib/sebi-ipo-automation";
import { requireApiRole } from "@/lib/require-api-role";
import { supabaseAdmin } from "@/lib/supabase-admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

function json(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store, no-cache, must-revalidate",
      Pragma: "no-cache",
    },
  });
}

async function logResult(
  status: "success" | "failed",
  message: string
) {
  try {
    const { error } = await supabaseAdmin
      .from("automation_logs")
      .insert({
        task_name: "SEBI IPO DRHP Collection",
        status,
        message: message.slice(0, 500),
      });

    if (error) {
      console.error("SEBI automation log failed:", error.message);
    }
  } catch (error) {
    console.error(
      "SEBI automation logging exception:",
      error instanceof Error ? error.message : "Unknown error"
    );
  }
}

async function runCollection() {
  try {
    const collection = await collectSebiListings();

    const message = [
      "SEBI collection completed.",
      `Detected: ${collection.detected}.`,
      `Processed: ${collection.processed}.`,
      `Inserted: ${collection.inserted}.`,
      `Duplicates: ${collection.duplicates}.`,
      `Evidence inserted: ${collection.evidenceInserted}.`,
      `Evidence duplicates: ${collection.evidenceDuplicates}.`,
      `Queue errors: ${collection.queueErrors}.`,
      `Remaining in listing: ${collection.remainingInListing}.`,
    ].join(" ");

    await logResult(
      collection.success ? "success" : "failed",
      message
    );

    return json(
      {
        success: collection.success,
        status: collection.success ? "success" : "failed",
        collection,
        pdfVerification: {
          status: "not_started",
          message:
            "Run the separate PDF Verification control to process pending records.",
        },
        automaticLinking: false,
        automaticVerification: false,
        automaticPublication: false,
        review_status: "pending",
      },
      collection.success ? 200 : 502
    );
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Unknown collection error";

    console.error("SEBI listing collection failed:", message);

    await logResult("failed", message);

    return json(
      {
        success: false,
        status: "failed",
        error: message,
      },
      502
    );
  }
}

export async function POST(request: NextRequest) {
  const origin = request.headers.get("origin");

  if (!origin || origin !== request.nextUrl.origin) {
    return json(
      {
        success: false,
        error: "Invalid request origin.",
      },
      403
    );
  }

  try {
    const auth = await requireApiRole(["owner", "admin"]);

    if (!auth.authorized) {
      return auth.response;
    }

    return await runCollection();
  } catch (error) {
    console.error("SEBI collection authorization failed:", error);

    return json(
      {
        success: false,
        error: "Unable to authorize collection request.",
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
      {
        success: false,
        error: "Unauthorized cron request.",
      },
      401
    );
  }

  return runCollection();
}
