// Unit tests for lib/sebi-pdf-links.ts.
// Run: npm test   (uses Node's built-in test runner and type stripping)

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  decodeHtmlEntities,
  extractPdfCandidates,
  isAllowedSebiPdfUrl,
  pdfNotFoundSignals,
  pdfUrlRejectReason,
  readAttribute,
} from "../lib/sebi-pdf-links.ts";

const BASE = new URL(
  "https://www.sebi.gov.in/filings/public-issues/dec-2026/example-ltd-drhp_12345.html"
);
const PDF = "https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/1765000000000.pdf";

// ---------------------------------------------------------------------------
// Verbatim copies of the previous implementation (lib/sebi-ipo-automation.ts
// at commit 8974de5), used to prove backward compatibility.
// ---------------------------------------------------------------------------
const OLD_HOSTS = new Set(["www.sebi.gov.in", "sebi.gov.in"]);

function oldValidPdf(url) {
  const p = url.pathname.toLowerCase();
  return (
    url.protocol === "https:" &&
    OLD_HOSTS.has(url.hostname) &&
    !url.username &&
    !url.password &&
    !url.port &&
    p.endsWith(".pdf") &&
    (p.startsWith("/sebi_data/attachdocs/") ||
      p.startsWith("/sebi_data/commondocs/") ||
      p.startsWith("/filings/public-issues/"))
  );
}

function oldExtractCandidates(html, detailUrl, clean) {
  const links = [
    ...html.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi),
  ];
  const found = new Map();
  for (const link of links) {
    try {
      const url = new URL(link[1].replace(/&amp;/gi, "&"), detailUrl.href);
      if (!oldValidPdf(url)) continue;
      const pos = link.index ?? 0;
      const context = html.slice(
        Math.max(0, pos - 250),
        Math.min(html.length, pos + link[0].length + 400)
      );
      found.set(url.href, { url: url.href, label: clean(`${link[2]} ${context}`) });
    } catch {
      // ignore
    }
  }
  return [...found.values()];
}

const oldExtractUrls = (html, detailUrl) =>
  oldExtractCandidates(html, detailUrl, x => x).map(c => c.url);

// Same cleaner as clean() in lib/sebi-ipo-automation.ts.
const clean = value =>
  value
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();

const urls = html => extractPdfCandidates(html, BASE).candidates.map(c => c.url);

// ---------------------------------------------------------------------------
// URL policy
// ---------------------------------------------------------------------------
test("URL policy is identical to the previous validPdf()", () => {
  const samples = [
    PDF,
    "https://sebi.gov.in/sebi_data/commondocs/a/b.pdf",
    "https://www.sebi.gov.in/filings/public-issues/x/y.PDF",
    "https://www.sebi.gov.in/SEBI_DATA/AttachDocs/x.pdf",
    "https://www.sebi.gov.in/sebi_data/attachdocs/x.pdf?v=2#page=1",
    "http://www.sebi.gov.in/sebi_data/attachdocs/x.pdf",
    "https://evil.example/sebi_data/attachdocs/x.pdf",
    "https://www.sebi.gov.in.evil.example/sebi_data/attachdocs/x.pdf",
    "https://evil.example/?u=https://www.sebi.gov.in/sebi_data/attachdocs/x.pdf",
    "https://user:pw@www.sebi.gov.in/sebi_data/attachdocs/x.pdf",
    "https://www.sebi.gov.in:8443/sebi_data/attachdocs/x.pdf",
    "https://www.sebi.gov.in/other/x.pdf",
    "https://www.sebi.gov.in/sebi_data/attachdocs/x.pdf.html",
    "https://www.sebi.gov.in/sebi_data/attachdocs/x",
    "https://www.sebi.gov.in/web/?file=/sebi_data/attachdocs/x.pdf",
    "javascript:alert(1)//.pdf",
    "data:application/pdf;base64,AAAA",
  ];

  for (const sample of samples) {
    const url = new URL(sample);
    assert.equal(isAllowedSebiPdfUrl(url), oldValidPdf(url), sample);
  }
});

test("reject reasons name the broken rule", () => {
  const reason = value => pdfUrlRejectReason(new URL(value));
  assert.equal(reason(PDF), null);
  assert.equal(reason("http://www.sebi.gov.in/sebi_data/attachdocs/x.pdf"), "non_https");
  assert.equal(reason("https://evil.example/sebi_data/attachdocs/x.pdf"), "untrusted_host");
  assert.equal(reason("https://a:b@www.sebi.gov.in/sebi_data/attachdocs/x.pdf"), "credentials_or_port");
  assert.equal(reason("https://www.sebi.gov.in:444/sebi_data/attachdocs/x.pdf"), "credentials_or_port");
  assert.equal(reason("https://www.sebi.gov.in/sebi_data/attachdocs/x.html"), "not_pdf_path");
  assert.equal(reason("https://www.sebi.gov.in/downloads/x.pdf"), "path_not_allowed");
});

// ---------------------------------------------------------------------------
// Backward compatibility of anchor detection
// ---------------------------------------------------------------------------
test("pages the old parser handled get exactly the same candidates and labels", () => {
  const fixtures = [
    `<a href="${PDF}">DRHP</a>`,
    `<a class="x" href='/sebi_data/attachdocs/dec-2026/a.pdf' target="_blank">A</a>
     <a href="/sebi_data/commondocs/dec-2026/b.pdf">B</a>`,
    `<A HREF="../../../sebi_data/attachdocs/c.pdf">C</A>`,
    `<a href="https://www.sebi.gov.in/sebi_data/attachdocs/d.pdf?x=1&amp;y=2">D</a>`,
    `<a href="${PDF}">one</a><a href="${PDF}">duplicate</a>`,
    `<a href="https://evil.example/x.pdf">bad</a><a href="${PDF}">good</a>`,
    // Old regex quirk kept on purpose: the LAST href= in the tag wins.
    `<a href="/sebi_data/attachdocs/first.pdf" data-href="/sebi_data/attachdocs/last.pdf">Q</a>`,
    // Anchor plus other sources: other sources must not be added.
    `<a href="${PDF}">DRHP</a><iframe src="/sebi_data/attachdocs/other.pdf"></iframe>
     <embed src="/sebi_data/attachdocs/e.pdf"><object data="/sebi_data/attachdocs/o.pdf"></object>
     <a href=/sebi_data/attachdocs/unquoted.pdf>U</a>`,
  ];

  for (const html of fixtures) {
    const before = oldExtractCandidates(html, BASE, clean);
    assert.ok(before.length > 0, "fixture must be one the old parser handled");

    const { candidates, diagnostics } = extractPdfCandidates(html, BASE, clean);
    assert.deepEqual(candidates, before, html);
    assert.equal(diagnostics.candidateSource, "legacy_anchor");
    assert.equal(diagnostics.acceptedCandidates, before.length);
  }
});

test("anchor and other tags with different URLs: only anchor candidates are used", () => {
  const html = `<iframe src="/sebi_data/attachdocs/iframe.pdf"></iframe>
                <a href="${PDF}">DRHP</a>
                <object data="/sebi_data/attachdocs/object.pdf"></object>`;
  const { candidates, diagnostics } = extractPdfCandidates(html, BASE);

  assert.deepEqual(candidates.map(c => c.url), [PDF]);
  assert.equal(diagnostics.candidateSource, "legacy_anchor");
  assert.equal(diagnostics.legacyAnchorCandidates, 1);
  assert.equal(diagnostics.extendedCandidates, 0, "extended tier is not run");
});

test("R-2: legacy candidates found -> extended scan does not run", () => {
  // Only the extended scan increments tagsScanned, urlSources and the
  // rejection counters, so all-zero tier-2 counters on a page full of
  // iframe/embed/object tags prove it was skipped.
  const html = `<a href="${PDF}">DRHP</a>
    <iframe src="/sebi_data/attachdocs/i.pdf"></iframe>
    <embed src="https://evil.example/e.pdf"><object data="/web/?file=/sebi_data/attachdocs/o.pdf"></object>`;
  const { candidates, diagnostics } = extractPdfCandidates(html, BASE);

  assert.deepEqual(candidates.map(c => c.url), [PDF]);
  assert.equal(diagnostics.candidateSource, "legacy_anchor");
  assert.equal(diagnostics.acceptedCandidates, 1);
  assert.deepEqual(diagnostics.tagsScanned, { a: 0, iframe: 0, embed: 0, object: 0 });
  assert.equal(diagnostics.urlSources, 0);
  assert.equal(diagnostics.extendedCandidates, 0);
  assert.equal(diagnostics.viewerUnwrapped, 0);
  assert.equal(diagnostics.viewerRejected, 0);
  assert.equal(diagnostics.pdfPathSourcesRejected, 0);
  assert.ok(Object.values(diagnostics.rejected).every(count => count === 0));

  // Same tags without the anchor: the extended scan runs and counts them.
  const withoutAnchor = extractPdfCandidates(html.replace(/<a [^>]*>DRHP<\/a>/, ""), BASE);
  assert.equal(withoutAnchor.diagnostics.candidateSource, "extended");
  assert.deepEqual(withoutAnchor.diagnostics.tagsScanned, { a: 0, iframe: 1, embed: 1, object: 1 });
});

test("extended tier is used only when the old anchor parser finds nothing", () => {
  const html = `<a href="/about">About</a>
                <iframe src="/sebi_data/attachdocs/iframe.pdf"></iframe>
                <embed src="/sebi_data/attachdocs/iframe.pdf">`;
  const { candidates, diagnostics } = extractPdfCandidates(html, BASE);

  assert.deepEqual(candidates.map(c => c.url), [
    "https://www.sebi.gov.in/sebi_data/attachdocs/iframe.pdf",
  ]);
  assert.equal(diagnostics.candidateSource, "extended");
  assert.equal(diagnostics.legacyAnchorCandidates, 0);
});

test("same PDF in different URL forms stays two URL candidates (merged later by SHA-256)", () => {
  const html = `<a href="${PDF}">View</a><a href="${PDF}?download=1">Download</a>`;
  assert.deepEqual(urls(html), [PDF, `${PDF}?download=1`]);
});

// ---------------------------------------------------------------------------
// New sources
// ---------------------------------------------------------------------------
test("iframe src, embed src and object data are detected", () => {
  assert.deepEqual(urls(`<iframe src="${PDF}" width="100%"></iframe>`), [PDF]);
  assert.deepEqual(urls(`<embed type="application/pdf" src="${PDF}">`), [PDF]);
  assert.deepEqual(urls(`<object data="${PDF}" type="application/pdf"></object>`), [PDF]);
});

test("old parser missed these; new parser finds them", () => {
  const html = `<iframe src="${PDF}"></iframe>`;
  assert.deepEqual(oldExtractUrls(html, BASE), []);
  assert.deepEqual(urls(html), [PDF]);
});

test("unquoted attributes and anchors without </a> are read", () => {
  assert.deepEqual(urls(`<a href=/sebi_data/attachdocs/u.pdf>U`), [
    "https://www.sebi.gov.in/sebi_data/attachdocs/u.pdf",
  ]);
  assert.deepEqual(urls(`<IFRAME SRC=/sebi_data/attachdocs/v.pdf></IFRAME>`), [
    "https://www.sebi.gov.in/sebi_data/attachdocs/v.pdf",
  ]);
});

test("a SEBI viewer URL is unwrapped only to an allowed SEBI PDF", () => {
  const inner = "https://www.sebi.gov.in/sebi_data/attachdocs/dec-2026/w.pdf";

  assert.deepEqual(urls(`<iframe src="/web/?file=${encodeURIComponent(inner)}"></iframe>`), [inner]);
  assert.deepEqual(urls(`<iframe src="/web/?file=/sebi_data/attachdocs/dec-2026/w.pdf"></iframe>`), [inner]);

  // External PDF inside a SEBI viewer: rejected.
  assert.deepEqual(urls(`<iframe src="/web/?file=https://evil.example/x.pdf"></iframe>`), []);
  // SEBI PDF inside an external viewer: rejected (outer host untrusted).
  assert.deepEqual(urls(`<iframe src="https://evil.example/view?file=${encodeURIComponent(inner)}"></iframe>`), []);
  // Plain-http SEBI viewer: rejected.
  assert.deepEqual(urls(`<iframe src="http://www.sebi.gov.in/web/?file=${encodeURIComponent(inner)}"></iframe>`), []);
});

test("viewer and direct link to the same PDF give one candidate", () => {
  // Both sources are found only by the extended tier (no <a href>), so the
  // viewer/direct de-duplication really runs. Checked in both orders.
  const viewer = `<iframe src="/web/?file=${encodeURIComponent(PDF)}"></iframe>`;
  const direct = `<object data="${PDF}" type="application/pdf"></object>`;

  for (const html of [`${viewer}\n${direct}`, `${direct}\n${viewer}`]) {
    const { candidates, diagnostics } = extractPdfCandidates(html, BASE);

    assert.equal(diagnostics.candidateSource, "extended", html);
    assert.deepEqual(candidates.map(c => c.url), [PDF], html);
    assert.equal(isAllowedSebiPdfUrl(new URL(candidates[0].url)), true, html);

    assert.equal(diagnostics.legacyAnchorCandidates, 0, html);
    assert.deepEqual(diagnostics.tagsScanned, { a: 0, iframe: 1, embed: 0, object: 1 }, html);
    assert.equal(diagnostics.urlSources, 2, html);
    assert.equal(diagnostics.viewerUnwrapped, 1, html);
    assert.equal(diagnostics.viewerRejected, 0, html);
    assert.equal(diagnostics.extendedCandidates, 1, html);
    assert.equal(diagnostics.acceptedCandidates, 1, html);
    assert.equal(diagnostics.pdfPathSourcesRejected, 0, html);
    assert.ok(Object.values(diagnostics.rejected).every(count => count === 0), html);
  }
});

// ---------------------------------------------------------------------------
// Relative URLs and entities
// ---------------------------------------------------------------------------
test("relative URLs resolve against the detail page", () => {
  assert.deepEqual(urls(`<a href="/sebi_data/attachdocs/r1.pdf">1</a>`), [
    "https://www.sebi.gov.in/sebi_data/attachdocs/r1.pdf",
  ]);
  assert.deepEqual(urls(`<a href="//www.sebi.gov.in/sebi_data/attachdocs/r2.pdf">2</a>`), [
    "https://www.sebi.gov.in/sebi_data/attachdocs/r2.pdf",
  ]);
  assert.deepEqual(urls(`<a href="r3.pdf">3</a>`), [
    "https://www.sebi.gov.in/filings/public-issues/dec-2026/r3.pdf",
  ]);
  assert.deepEqual(urls(`<a href="  /sebi_data/attachdocs/r4.pdf\n">4</a>`), [
    "https://www.sebi.gov.in/sebi_data/attachdocs/r4.pdf",
  ]);
});

test("HTML entities in URLs are decoded before validation", () => {
  assert.deepEqual(urls(`<a href="&#x2F;sebi_data&#47;attachdocs/e1.pdf">e</a>`), [
    "https://www.sebi.gov.in/sebi_data/attachdocs/e1.pdf",
  ]);
  // Extended tier (no quoted anchor found): all entities are decoded.
  assert.deepEqual(urls(`<iframe src="/sebi_data/attachdocs/e2.pdf?a=1&#38;b=2&#x26;c=3&amp;d=4"></iframe>`), [
    "https://www.sebi.gov.in/sebi_data/attachdocs/e2.pdf?a=1&b=2&c=3&d=4",
  ]);

  // Legacy tier (quoted <a href>): unchanged on purpose, only &amp; is
  // decoded, exactly as the old parser did.
  const legacyHtml = `<a href="/sebi_data/attachdocs/e3.pdf?a=1&#38;b=2">e</a>`;
  assert.deepEqual(urls(legacyHtml), oldExtractUrls(legacyHtml, BASE));
  // An entity cannot smuggle in an untrusted host.
  assert.deepEqual(urls(`<a href="https:&#x2F;&#x2F;evil.example/sebi_data/attachdocs/x.pdf">x</a>`), []);
});

test("decodeHtmlEntities handles valid and leaves invalid references", () => {
  assert.equal(decodeHtmlEntities("a&amp;b&quot;c&#39;d&lt;e&gt;f"), "a&b\"c'd<e>f");
  assert.equal(decodeHtmlEntities("&amp;amp;"), "&amp;");
  assert.equal(decodeHtmlEntities("&#0;&#xD800;&#99999999;&unknown;"), "&#0;&#xD800;&#99999999;&unknown;");
  assert.equal(decodeHtmlEntities("&#x41;&#66;"), "AB");
});

test("readAttribute reads quoted, unquoted and first-occurrence values", () => {
  assert.equal(readAttribute(` class="x" href="/a.pdf"`, "href"), "/a.pdf");
  assert.equal(readAttribute(` HREF='/b.pdf'`, "href"), "/b.pdf");
  assert.equal(readAttribute(` href=/c.pdf target=_blank`, "href"), "/c.pdf");
  assert.equal(readAttribute(` href="/first.pdf" href="/second.pdf"`, "href"), "/first.pdf");
  assert.equal(readAttribute(` data-href="/x.pdf"`, "href"), null);
  assert.equal(readAttribute(` download`, "href"), null);
});

// ---------------------------------------------------------------------------
// Rejection of untrusted sources through every tag
// ---------------------------------------------------------------------------
test("no tag type can introduce an external or unsafe PDF", () => {
  const bad = [
    "https://evil.example/sebi_data/attachdocs/x.pdf",
    "http://www.sebi.gov.in/sebi_data/attachdocs/x.pdf",
    "https://www.sebi.gov.in.evil.example/sebi_data/attachdocs/x.pdf",
    "https://u:p@www.sebi.gov.in/sebi_data/attachdocs/x.pdf",
    "https://www.sebi.gov.in:8443/sebi_data/attachdocs/x.pdf",
    "https://www.sebi.gov.in/uploads/x.pdf",
    "javascript:alert(1)",
    "data:application/pdf;base64,AAAA",
  ];

  for (const value of bad) {
    const html = `<a href="${value}">a</a><iframe src="${value}"></iframe>
                  <embed src="${value}"><object data="${value}"></object>`;
    assert.deepEqual(urls(html), [], value);
  }
});

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------
test("diagnostics count tags, sources and rejections without URLs", () => {
  const html = `<a href="/about">x</a>
    <a href="https://evil.example/x.pdf">ext</a>
    <iframe src="/sebi_data/other/x.pdf"></iframe>
    <embed src="http://www.sebi.gov.in/sebi_data/attachdocs/x.pdf">
    <object></object>`;
  const { candidates, diagnostics } = extractPdfCandidates(html, BASE);

  assert.equal(candidates.length, 0);
  assert.deepEqual(diagnostics.tagsScanned, { a: 2, iframe: 1, embed: 1, object: 1 });
  assert.equal(diagnostics.urlSources, 4);
  assert.equal(diagnostics.acceptedCandidates, 0);
  assert.equal(diagnostics.rejected.not_pdf_path, 1);
  assert.equal(diagnostics.rejected.untrusted_host, 1);
  assert.equal(diagnostics.rejected.path_not_allowed, 1);
  assert.equal(diagnostics.rejected.non_https, 1);
  assert.equal(diagnostics.pdfPathSourcesRejected, 3);
  const serialized = JSON.stringify(diagnostics);
  assert.ok(!serialized.includes("evil"));
  assert.ok(!serialized.includes("://"));
  assert.ok(!serialized.includes("sebi.gov"));
});

test("pdf_not_found signals distinguish what the static HTML contained", () => {
  const signals = html => pdfNotFoundSignals(extractPdfCandidates(html, BASE).diagnostics);

  assert.deepEqual(signals(`<p>No documents yet</p>`), [
    "NO_ALLOWED_SEBI_PDF_LINK",
    "NO_PDF_REFERENCE_IN_STATIC_HTML",
  ]);
  assert.deepEqual(signals(`<a href="https://evil.example/x.pdf">x</a>`), [
    "NO_ALLOWED_SEBI_PDF_LINK",
    "PDF_LINKS_PRESENT_BUT_REJECTED_BY_POLICY",
  ]);
  assert.deepEqual(signals(`<script>openDoc('/sebi_data/attachdocs/x.pdf')</script>`), [
    "NO_ALLOWED_SEBI_PDF_LINK",
    "PDF_REFERENCE_IN_SCRIPT",
  ]);
  assert.deepEqual(signals(`<div data-doc="/sebi_data/attachdocs/x.pdf">Doc</div>`), [
    "NO_ALLOWED_SEBI_PDF_LINK",
    "PDF_REFERENCE_OUTSIDE_SUPPORTED_TAGS",
  ]);
});

test("accepted candidates keep a cleaned label from link text and context", () => {
  const { candidates } = extractPdfCandidates(
    `<td>Draft Red Herring Prospectus</td><td><a href="${PDF}">  Download   PDF </a></td>`,
    BASE,
    value => value.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim()
  );
  assert.equal(candidates.length, 1);
  assert.match(candidates[0].label, /^Download PDF /);
  assert.match(candidates[0].label, /Draft Red Herring Prospectus/);
});

// ---------------------------------------------------------------------------
// R-1: quote-aware tag parsing
// ---------------------------------------------------------------------------
test("R-1: '>' inside a quoted attribute does not cut the tag short", () => {
  assert.deepEqual(
    urls(`<iframe title="Document > preview" src="/sebi_data/attachdocs/file.pdf">`),
    ["https://www.sebi.gov.in/sebi_data/attachdocs/file.pdf"]
  );
  assert.deepEqual(
    urls(`<embed title='a > b' src=/sebi_data/attachdocs/e.pdf>`),
    ["https://www.sebi.gov.in/sebi_data/attachdocs/e.pdf"]
  );
  assert.deepEqual(
    urls(`<object type="application/pdf" aria-label="x>y>z" data="/sebi_data/attachdocs/o.pdf"></object>`),
    ["https://www.sebi.gov.in/sebi_data/attachdocs/o.pdf"]
  );
});

test("R-1: anchor with '>' in a quoted attribute is found with its link text", () => {
  // The legacy regex stops at the first '>', so it finds nothing here and
  // the extended tier handles the page.
  const html = `<a title="Open > PDF" href="/sebi_data/attachdocs/t.pdf">Draft Red Herring Prospectus</a>`;
  const { candidates, diagnostics } = extractPdfCandidates(html, BASE);

  assert.equal(diagnostics.candidateSource, "extended");
  assert.deepEqual(candidates.map(c => c.url), ["https://www.sebi.gov.in/sebi_data/attachdocs/t.pdf"]);
  assert.match(candidates[0].label, /^Draft Red Herring Prospectus /);
});

test("R-1: quoted text cannot inject an attribute or a tag", () => {
  // The '>' and src= are inside the title value; the real src is external.
  assert.deepEqual(
    urls(`<iframe title="x > src=/sebi_data/attachdocs/fake.pdf" src="https://evil.example/x.pdf"></iframe>`),
    []
  );
  // A tag written inside another element's attribute value is text.
  assert.deepEqual(
    urls(`<div title="<iframe src=/sebi_data/attachdocs/fake.pdf>">Doc</div>`),
    []
  );
});

// ---------------------------------------------------------------------------
// R-3: fake tags in comments and scripts, viewer rejection diagnostics
// ---------------------------------------------------------------------------
test("R-3: tags inside HTML comments are not candidates", () => {
  const html = `<!-- <iframe src="/sebi_data/attachdocs/c1.pdf"></iframe>
    <embed src="/sebi_data/attachdocs/c2.pdf"> <object data="/sebi_data/attachdocs/c3.pdf"></object>
    <a href=/sebi_data/attachdocs/c4.pdf>old</a> -->`;
  const { candidates, diagnostics } = extractPdfCandidates(html, BASE);

  assert.deepEqual(candidates, []);
  assert.deepEqual(diagnostics.tagsScanned, { a: 0, iframe: 0, embed: 0, object: 0 });

  // Unclosed comment: the rest of the page is comment text.
  assert.deepEqual(urls(`<!-- <iframe src="/sebi_data/attachdocs/c5.pdf">`), []);
  // A real tag after the comment is still found.
  assert.deepEqual(urls(`${html}<iframe src="/sebi_data/attachdocs/real.pdf"></iframe>`), [
    "https://www.sebi.gov.in/sebi_data/attachdocs/real.pdf",
  ]);
});

test("R-3: tags inside script text are not candidates", () => {
  const script = `<script>
    var viewer = '<iframe src="/sebi_data/attachdocs/s1.pdf"></iframe>';
    document.write("<embed src=/sebi_data/attachdocs/s2.pdf><object data=/sebi_data/attachdocs/s3.pdf>");
    if (a > b) { html += "<a href=/sebi_data/attachdocs/s4.pdf>x</a>"; }
  </script>`;
  const { candidates, diagnostics } = extractPdfCandidates(script, BASE);

  assert.deepEqual(candidates, []);
  assert.deepEqual(diagnostics.tagsScanned, { a: 0, iframe: 0, embed: 0, object: 0 });
  assert.deepEqual(pdfNotFoundSignals(diagnostics), [
    "NO_ALLOWED_SEBI_PDF_LINK",
    "PDF_REFERENCE_IN_SCRIPT",
  ]);

  // Unclosed script: the rest of the page is script text.
  assert.deepEqual(urls(`<script>var x = '<iframe src="/sebi_data/attachdocs/s5.pdf">';`), []);
  // A real tag after </script> is still found.
  assert.deepEqual(urls(`${script}<iframe src="/sebi_data/attachdocs/real.pdf"></iframe>`), [
    "https://www.sebi.gov.in/sebi_data/attachdocs/real.pdf",
  ]);
});

test("R-3: viewer URL with an invalid or external PDF is rejected and counted", () => {
  const sebiPdf = encodeURIComponent("https://www.sebi.gov.in/sebi_data/attachdocs/v.pdf");
  const cases = [
    { src: "/web/?file=https://evil.example/x.pdf", reason: "not_pdf_path" },
    { src: "/web/?file=http://www.sebi.gov.in/sebi_data/attachdocs/x.pdf", reason: "not_pdf_path" },
    { src: "/web/?file=/sebi_data/other/x.pdf", reason: "not_pdf_path" },
    { src: "/web/?file=https://www.sebi.gov.in:8443/sebi_data/attachdocs/x.pdf", reason: "not_pdf_path" },
    { src: `https://evil.example/view?file=${sebiPdf}`, reason: "untrusted_host" },
    { src: `http://www.sebi.gov.in/web/?file=${sebiPdf}`, reason: "non_https" },
  ];

  for (const { src, reason } of cases) {
    const { candidates, diagnostics } = extractPdfCandidates(`<iframe src="${src}"></iframe>`, BASE);

    assert.deepEqual(candidates, [], src);
    assert.equal(diagnostics.viewerUnwrapped, 0, src);
    assert.equal(diagnostics.viewerRejected, 1, src);
    assert.equal(diagnostics.rejected[reason], 1, src);
    assert.equal(diagnostics.pdfPathSourcesRejected, 1, src);
    assert.deepEqual(pdfNotFoundSignals(diagnostics), [
      "NO_ALLOWED_SEBI_PDF_LINK",
      "PDF_LINKS_PRESENT_BUT_REJECTED_BY_POLICY",
    ], src);

    const serialized = JSON.stringify(diagnostics);
    assert.ok(!serialized.includes("://"), src);
    assert.ok(!serialized.includes("evil"), src);
  }

  // A ?file= value that is not a PDF is not counted as a viewer rejection.
  const notPdf = extractPdfCandidates(`<iframe src="/web/?file=notes.txt"></iframe>`, BASE).diagnostics;
  assert.equal(notPdf.viewerRejected, 0);
  assert.equal(notPdf.pdfPathSourcesRejected, 0);
});

// ---------------------------------------------------------------------------
// Known legacy limitation: quoted anchors in comments/scripts
// ---------------------------------------------------------------------------
test("known legacy limitation: quoted anchors in comments/scripts are still detected", () => {
  // Kept unchanged on purpose (backward compatibility). If this test starts
  // failing, the legacy parser behaviour has changed.
  const fixtures = [
    `<!-- <a href="/sebi_data/attachdocs/commented.pdf">old</a> -->`,
    `<script>html = '<a href="/sebi_data/attachdocs/scripted.pdf">x</a>';</script>`,
  ];

  for (const html of fixtures) {
    const { candidates, diagnostics } = extractPdfCandidates(html, BASE, clean);

    assert.equal(diagnostics.candidateSource, "legacy_anchor", html);
    assert.equal(candidates.length, 1, html);
    assert.deepEqual(candidates, oldExtractCandidates(html, BASE, clean), html);
  }
});

test("known legacy limitation: the strict allowlist still applies to every URL", () => {
  const html = `<!-- <a href="https://evil.example/sebi_data/attachdocs/x.pdf">a</a>
      <a href="http://www.sebi.gov.in/sebi_data/attachdocs/x.pdf">b</a>
      <a href="https://www.sebi.gov.in:8443/sebi_data/attachdocs/x.pdf">c</a>
      <a href="https://www.sebi.gov.in/uploads/x.pdf">d</a>
      <a href="/sebi_data/attachdocs/allowed.pdf">e</a> -->
    <script>s = '<a href="https://u:p@www.sebi.gov.in/sebi_data/attachdocs/y.pdf">f</a>';</script>`;
  const { candidates } = extractPdfCandidates(html, BASE);

  assert.deepEqual(candidates.map(c => c.url), [
    "https://www.sebi.gov.in/sebi_data/attachdocs/allowed.pdf",
  ]);
  for (const candidate of candidates) {
    assert.equal(isAllowedSebiPdfUrl(new URL(candidate.url)), true, candidate.url);
  }
});
