// Unit tests for lib/sebi-pdf-fallback.ts: the known-PDF fallback rules are
// unchanged and the parser diagnostics are always returned.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  resolveWithKnownPdfFallback,
  shouldTryKnownPdfFallback,
} from "../lib/sebi-pdf-fallback.ts";

const diagnostics = { candidateSource: "none", acceptedCandidates: 0 };

const parser = (status, extra = {}) => ({
  status,
  pdfUrl: null,
  pdfHash: null,
  ipoType: null,
  documentType: null,
  underlyingDocumentType: null,
  documentClassificationStatus: "unverified",
  issuerIdentityStatus: "unverified",
  validationStatus: "unverified",
  signals: [],
  issuerMatch: false,
  ...extra,
});

const known = (extra = {}) =>
  parser("pdf_processed", {
    pdfUrl: "https://www.sebi.gov.in/sebi_data/attachdocs/x.pdf",
    issuerMatch: true,
    signals: ["RECOVERED_FROM_EXISTING_QUEUE_EVIDENCE"],
    ...extra,
  });

test("fallback runs for exactly the same three statuses as before", () => {
  for (const status of ["pdf_candidate_scan_incomplete", "pdf_not_found", "pdf_fetch_failed"]) {
    assert.equal(shouldTryKnownPdfFallback(status), true, status);
  }

  for (const status of [
    "pdf_processed",
    "pdf_text_empty",
    "pdf_issuer_mismatch",
    "multiple_issuer_matching_pdfs",
    "too_many_pdf_candidates",
    "detail_page_http_503",
    "invalid_filing_url",
  ]) {
    assert.equal(shouldTryKnownPdfFallback(status), false, status);
  }
});

test("ineligible status: loader is never called, result unchanged", async () => {
  let calls = 0;
  const original = parser("pdf_text_empty");

  const resolution = await resolveWithKnownPdfFallback(original, async () => {
    calls++;
    return known();
  });

  assert.equal(calls, 0);
  assert.equal(resolution.result, original);
  assert.equal(resolution.fallbackUsed, false);
  assert.equal(resolution.parserLinkDiagnostics, null);
});

test("successful fallback replaces the result and keeps parser diagnostics", async () => {
  const original = parser("pdf_not_found", { pdfLinkDiagnostics: diagnostics });
  const recovered = known();

  const resolution = await resolveWithKnownPdfFallback(original, async () => recovered);

  assert.equal(resolution.result, recovered);
  assert.equal(resolution.fallbackUsed, true);
  assert.equal(resolution.parserLinkDiagnostics, diagnostics);
});

test("fallback without a PDF URL or issuer match is not used", async () => {
  const original = parser("pdf_fetch_failed");

  for (const candidate of [null, known({ pdfUrl: null }), known({ issuerMatch: false })]) {
    const resolution = await resolveWithKnownPdfFallback(original, async () => candidate);
    assert.equal(resolution.result, original);
    assert.equal(resolution.fallbackUsed, false);
  }
});

test("missing diagnostics are reported as null, not undefined", async () => {
  const resolution = await resolveWithKnownPdfFallback(
    parser("pdf_candidate_scan_incomplete"),
    async () => null
  );
  assert.equal(resolution.parserLinkDiagnostics, null);
});
