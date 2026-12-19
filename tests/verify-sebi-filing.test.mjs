// verifySebiFiling() with the real module and a fake network.
// Covers R-1 (anchor-first tiers), SHA-256 de-duplication (T-1) and
// pdf_not_found diagnostics/signals (T-2). No database, no real network.

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";

import {
  htmlResponse,
  installFetch,
  loadAutomation,
  pdfResponse,
} from "./helpers/automation-harness.mjs";
import { resolveWithKnownPdfFallback } from "../lib/sebi-pdf-fallback.ts";

const { verifySebiFiling } = await loadAutomation();

const DETAIL =
  "https://www.sebi.gov.in/filings/public-issues/dec-2026/example-capital-markets-limited-drhp_99001.html";
const COMPANY = "Example Capital Markets Limited";
const PDF_A = "https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/1765000000001.pdf";
const PDF_B = "https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/1765000000002.pdf";

const DRHP_TEXT =
  "DRAFT RED HERRING PROSPECTUS\nEXAMPLE CAPITAL MARKETS LIMITED\nThe issue is proposed to be listed on the main board.";
const OTHER_DRHP_TEXT =
  "DRAFT RED HERRING PROSPECTUS\nEXAMPLE CAPITAL MARKETS LIMITED\nSecond, different document version.";
const UNRELATED_TEXT = "DRAFT RED HERRING PROSPECTUS\nSOME OTHER ISSUER PRIVATE LIMITED";

const page = body => `<!doctype html><html><body>${body}</body></html>`;

let network;
afterEach(() => network?.restore());

// ---------------------------------------------------------------------------
// R-1 / T-1: anchors first, other sources only as a fallback tier
// ---------------------------------------------------------------------------
test("anchor and iframe with different PDFs: only the anchor PDF is used", async () => {
  network = installFetch({
    [DETAIL]: htmlResponse(
      page(`<a href="${PDF_A}">DRHP</a><iframe src="${PDF_B}"></iframe>`)
    ),
    [PDF_A]: pdfResponse(DRHP_TEXT),
    [PDF_B]: pdfResponse(OTHER_DRHP_TEXT),
  });

  const result = await verifySebiFiling(DETAIL, COMPANY);

  assert.equal(result.status, "pdf_processed");
  assert.equal(result.pdfUrl, PDF_A);
  assert.deepEqual(network.calls, [DETAIL, PDF_A], "iframe PDF must not be fetched");
  assert.ok(!result.signals.includes("DUPLICATE_PDF_URLS_MERGED_BY_SHA256"));
});

test("no usable anchor: iframe PDF is found and verified", async () => {
  network = installFetch({
    [DETAIL]: htmlResponse(page(`<iframe src="/web/?file=${encodeURIComponent(PDF_B)}"></iframe>`)),
    ["https://www.sebi.gov.in/web/?file=" + encodeURIComponent(PDF_B)]: () => {
      throw new Error("viewer page must not be fetched");
    },
    [PDF_B]: pdfResponse(DRHP_TEXT),
  });

  const result = await verifySebiFiling(DETAIL, COMPANY);

  assert.equal(result.status, "pdf_processed");
  assert.equal(result.pdfUrl, PDF_B);
  assert.deepEqual(network.calls, [DETAIL, PDF_B]);
});

test("anchor-only page behaves as before (single PDF, no extra signals)", async () => {
  network = installFetch({
    [DETAIL]: htmlResponse(page(`<a href='/sebi_data/attachdocs/dec-2026/1765000000001.pdf'>DRHP</a>`)),
    [PDF_A]: pdfResponse(DRHP_TEXT),
  });

  const result = await verifySebiFiling(DETAIL, COMPANY);

  assert.equal(result.status, "pdf_processed");
  assert.equal(result.pdfUrl, PDF_A);
  assert.equal(result.issuerMatch, true);
  assert.equal(result.pdfLinkDiagnostics, undefined);
  assert.deepEqual(result.signals.slice(0, 2), [
    "EXACT_ISSUER_PHRASE_FOUND_ON_FIRST_PAGE",
    "ONLY_ONE_PDF_MATCHED_ISSUER",
  ]);
});

// ---------------------------------------------------------------------------
// SHA-256 de-duplication
// ---------------------------------------------------------------------------
test("same PDF under two URL forms is verified once, not flagged as multiple", async () => {
  const sameAsA = `${PDF_A}?download=1`;

  network = installFetch({
    [DETAIL]: htmlResponse(page(`<a href="${PDF_A}">View</a> <a href="${sameAsA}">Download</a>`)),
    [PDF_A]: pdfResponse(DRHP_TEXT),
    [sameAsA]: pdfResponse(DRHP_TEXT),
  });

  const result = await verifySebiFiling(DETAIL, COMPANY);

  assert.deepEqual(network.calls, [DETAIL, PDF_A, sameAsA]);
  assert.equal(result.status, "pdf_processed");
  assert.equal(result.pdfUrl, PDF_A, "first URL is kept");
  assert.ok(result.signals.includes("DUPLICATE_PDF_URLS_MERGED_BY_SHA256"));
  assert.ok(!result.signals.includes("MULTIPLE_PDFS_MATCHED_ISSUER"));
});

test("two different PDFs matching the issuer are never merged", async () => {
  network = installFetch({
    [DETAIL]: htmlResponse(page(`<a href="${PDF_A}">A</a><a href="${PDF_B}">B</a>`)),
    [PDF_A]: pdfResponse(DRHP_TEXT),
    [PDF_B]: pdfResponse(OTHER_DRHP_TEXT),
  });

  const result = await verifySebiFiling(DETAIL, COMPANY);

  assert.equal(result.status, "multiple_issuer_matching_pdfs");
  assert.deepEqual(result.signals, ["MULTIPLE_PDFS_MATCHED_ISSUER"]);
  assert.equal(result.pdfUrl, null);
});

test("duplicate URL plus one unrelated PDF still selects the single issuer match", async () => {
  network = installFetch({
    [DETAIL]: htmlResponse(
      page(`<a href="${PDF_A}">A</a><a href="${PDF_A}?v=2">A again</a><a href="${PDF_B}">Other</a>`)
    ),
    [PDF_A]: pdfResponse(DRHP_TEXT),
    [`${PDF_A}?v=2`]: pdfResponse(DRHP_TEXT),
    [PDF_B]: pdfResponse(UNRELATED_TEXT),
  });

  const result = await verifySebiFiling(DETAIL, COMPANY);

  assert.equal(result.status, "pdf_processed");
  assert.equal(result.pdfUrl, PDF_A);
  assert.ok(result.signals.includes("DUPLICATE_PDF_URLS_MERGED_BY_SHA256"));
});

test("a failed fetch still makes the scan incomplete (retry behaviour unchanged)", async () => {
  network = installFetch({
    [DETAIL]: htmlResponse(page(`<a href="${PDF_A}">A</a><a href="${PDF_B}">B</a>`)),
    [PDF_A]: pdfResponse(DRHP_TEXT),
    [PDF_B]: () => new Response("not found", { status: 404 }),
  });

  const result = await verifySebiFiling(DETAIL, COMPANY);

  assert.equal(result.status, "pdf_candidate_scan_incomplete");
  assert.deepEqual(result.signals, ["ALL_CANDIDATES_NOT_VERIFIED_RETRY_REQUIRED"]);
});

// ---------------------------------------------------------------------------
// T-2: pdf_not_found diagnostics and signals
// ---------------------------------------------------------------------------
const notFoundCases = [
  {
    name: "no PDF reference at all",
    body: `<p>Documents will be uploaded shortly.</p>`,
    signal: "NO_PDF_REFERENCE_IN_STATIC_HTML",
  },
  {
    name: "PDF only inside a script",
    body: `<script>openDocument('/sebi_data/attachdocs/dec-2026/x.pdf')</script>`,
    signal: "PDF_REFERENCE_IN_SCRIPT",
  },
  {
    name: "PDF link on an untrusted host",
    body: `<a href="https://evil.example/sebi_data/attachdocs/x.pdf">Mirror</a>`,
    signal: "PDF_LINKS_PRESENT_BUT_REJECTED_BY_POLICY",
  },
  {
    name: "PDF path in an unsupported attribute",
    body: `<div data-document="/sebi_data/attachdocs/dec-2026/x.pdf">DRHP</div>`,
    signal: "PDF_REFERENCE_OUTSIDE_SUPPORTED_TAGS",
  },
];

for (const { name, body, signal } of notFoundCases) {
  test(`pdf_not_found carries diagnostics and signal: ${name}`, async () => {
    network = installFetch({ [DETAIL]: htmlResponse(page(body)) });

    const result = await verifySebiFiling(DETAIL, COMPANY);

    assert.equal(result.status, "pdf_not_found");
    assert.deepEqual(result.signals, ["NO_ALLOWED_SEBI_PDF_LINK", signal]);
    assert.equal(result.pdfUrl, null);
    assert.equal(result.issuerMatch, false);
    assert.deepEqual(network.calls, [DETAIL], "no PDF may be fetched");

    const diagnostics = result.pdfLinkDiagnostics;
    assert.ok(diagnostics);
    assert.equal(diagnostics.candidateSource, "none");
    assert.equal(diagnostics.acceptedCandidates, 0);
    assert.equal(diagnostics.legacyAnchorCandidates, 0);

    const serialized = JSON.stringify(diagnostics);
    assert.ok(!serialized.includes("://"), "diagnostics must not contain URLs");
    assert.ok(!serialized.toLowerCase().includes("example capital"), "no company name");
  });
}

test("other statuses do not get pdf_not_found diagnostics", async () => {
  network = installFetch({
    [DETAIL]: () => new Response("busy", { status: 503 }),
  });

  const result = await verifySebiFiling(DETAIL, COMPANY);

  assert.equal(result.status, "detail_page_http_503");
  assert.deepEqual(result.signals, []);
  assert.equal(result.pdfLinkDiagnostics, undefined);
});

// ---------------------------------------------------------------------------
// T-2: diagnostics survive the known-PDF fallback (real parser result)
// ---------------------------------------------------------------------------
test("parser diagnostics are kept when the known-PDF fallback succeeds", async () => {
  network = installFetch({
    [DETAIL]: htmlResponse(page(`<p>No document link</p>`)),
  });

  const parserResult = await verifySebiFiling(DETAIL, COMPANY);
  assert.equal(parserResult.status, "pdf_not_found");

  const knownResult = {
    ...parserResult,
    status: "pdf_processed",
    pdfUrl: PDF_A,
    issuerMatch: true,
    pdfLinkDiagnostics: undefined,
    signals: ["RECOVERED_FROM_EXISTING_QUEUE_EVIDENCE"],
  };

  const resolution = await resolveWithKnownPdfFallback(parserResult, async () => knownResult);

  assert.equal(resolution.fallbackUsed, true);
  assert.equal(resolution.result, knownResult);
  assert.equal(resolution.parserLinkDiagnostics, parserResult.pdfLinkDiagnostics);
  assert.equal(resolution.parserLinkDiagnostics.candidateSource, "none");
});

test("parser diagnostics are kept when the known-PDF fallback fails", async () => {
  network = installFetch({
    [DETAIL]: htmlResponse(page(`<p>No document link</p>`)),
  });

  const parserResult = await verifySebiFiling(DETAIL, COMPANY);
  const resolution = await resolveWithKnownPdfFallback(parserResult, async () => null);

  assert.equal(resolution.fallbackUsed, false);
  assert.equal(resolution.result, parserResult);
  assert.equal(resolution.parserLinkDiagnostics, parserResult.pdfLinkDiagnostics);
});

// ---------------------------------------------------------------------------
// R-3: fake tags in comments or scripts never cause a PDF fetch
// ---------------------------------------------------------------------------
test("fake tags inside a comment and a script are not fetched", async () => {
  network = installFetch({
    [DETAIL]: htmlResponse(
      page(
        `<!-- <iframe src="${PDF_A}"></iframe> -->` +
          `<script>var v = '<embed src="${PDF_B}">';</script>`
      )
    ),
  });

  const result = await verifySebiFiling(DETAIL, COMPANY);

  assert.equal(result.status, "pdf_not_found");
  assert.deepEqual(network.calls, [DETAIL], "no PDF may be fetched");
  assert.equal(result.pdfLinkDiagnostics.acceptedCandidates, 0);
});

// ---------------------------------------------------------------------------
// Known legacy limitation: only allowlisted URLs are ever fetched
// ---------------------------------------------------------------------------
test("known legacy limitation: commented anchors are fetched only if allowlisted", async () => {
  network = installFetch({
    [DETAIL]: htmlResponse(
      page(
        `<!-- <a href="${PDF_A}">DRHP</a>` +
          `<a href="https://evil.example/sebi_data/attachdocs/x.pdf">Mirror</a> -->`
      )
    ),
    [PDF_A]: pdfResponse(DRHP_TEXT),
  });

  const result = await verifySebiFiling(DETAIL, COMPANY);

  // Legacy behaviour kept: the commented SEBI PDF is still used ...
  assert.equal(result.status, "pdf_processed");
  assert.equal(result.pdfUrl, PDF_A);
  // ... but the external URL is never requested.
  assert.deepEqual(network.calls, [DETAIL, PDF_A]);
});
