/**
 * SEBI PDF link detection.
 *
 * Pure module: no network, database or framework imports, so it can be
 * unit-tested directly with `node --test`.
 *
 * Security rules (unchanged from the original validPdf()):
 *   - https only
 *   - host must be www.sebi.gov.in or sebi.gov.in
 *   - no username, password or explicit port
 *   - pathname must end with ".pdf"
 *   - pathname must start with one of the allowed SEBI prefixes
 * A PDF that fails any rule is never returned as a candidate.
 */

export const SEBI_HOSTS: ReadonlySet<string> = new Set([
  "www.sebi.gov.in",
  "sebi.gov.in",
]);

export const ALLOWED_PDF_PATH_PREFIXES: readonly string[] = [
  "/sebi_data/attachdocs/",
  "/sebi_data/commondocs/",
  "/filings/public-issues/",
];

/** Query parameters of a SEBI page URL that may carry the real PDF URL. */
const VIEWER_FILE_PARAMS: readonly string[] = ["file"];

/** Static HTML elements and the attribute that holds their URL. */
const SOURCE_ATTRIBUTE: Readonly<Record<SourceTag, string>> = {
  a: "href",
  iframe: "src",
  embed: "src",
  object: "data",
};

export type SourceTag = "a" | "iframe" | "embed" | "object";

export type PdfRejectReason =
  | "malformed_url"
  | "non_https"
  | "untrusted_host"
  | "credentials_or_port"
  | "not_pdf_path"
  | "path_not_allowed";

export type PdfCandidate = { url: string; label: string };

/**
 * Which tier produced the returned candidates:
 *   legacy_anchor - the previous <a href> parser (unchanged behaviour)
 *   extended      - iframe/embed/object/viewer/unquoted sources, used only
 *                   when the legacy parser found nothing
 *   none          - no allowed PDF found
 */
export type CandidateSource = "legacy_anchor" | "extended" | "none";

/** Counts only: never contains URLs, company names or page text. */
export type PdfLinkDiagnostics = {
  htmlLength: number;
  candidateSource: CandidateSource;
  legacyAnchorCandidates: number;
  extendedCandidates: number;
  tagsScanned: Record<SourceTag, number>;
  urlSources: number;
  acceptedCandidates: number;
  viewerUnwrapped: number;
  /** SEBI viewer-style URLs whose ?file= PDF was rejected by the policy. */
  viewerRejected: number;
  rejected: Record<PdfRejectReason, number>;
  pdfPathSourcesRejected: number;
  pdfMentionsInHtml: number;
  pdfMentionsInScripts: number;
};

export type PdfLinkExtraction = {
  candidates: PdfCandidate[];
  diagnostics: PdfLinkDiagnostics;
};

/**
 * Returns null when the URL is an allowed official SEBI PDF,
 * otherwise the first rule it breaks.
 */
export function pdfUrlRejectReason(url: URL): PdfRejectReason | null {
  if (url.protocol !== "https:") return "non_https";
  if (!SEBI_HOSTS.has(url.hostname)) return "untrusted_host";
  if (url.username || url.password || url.port) return "credentials_or_port";

  const path = url.pathname.toLowerCase();

  if (!path.endsWith(".pdf")) return "not_pdf_path";

  if (!ALLOWED_PDF_PATH_PREFIXES.some(prefix => path.startsWith(prefix))) {
    return "path_not_allowed";
  }

  return null;
}

export function isAllowedSebiPdfUrl(url: URL): boolean {
  return pdfUrlRejectReason(url) === null;
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  quot: '"',
  apos: "'",
  lt: "<",
  gt: ">",
  nbsp: " ",
};

/**
 * Decodes the HTML character references that can appear in an attribute
 * value: a small set of named entities plus decimal and hexadecimal
 * numeric references. Single pass, so "&amp;amp;" becomes "&amp;" as a
 * browser would produce. Unknown or invalid references are left as is.
 */
export function decodeHtmlEntities(value: string): string {
  return value.replace(
    /&(#\d{1,7}|#x[0-9a-f]{1,6}|[a-z]+);/gi,
    (match: string, body: string) => {
      if (body[0] === "#") {
        const isHex = body[1] === "x" || body[1] === "X";
        const codePoint = isHex
          ? parseInt(body.slice(2), 16)
          : parseInt(body.slice(1), 10);

        if (
          !Number.isFinite(codePoint) ||
          codePoint <= 0 ||
          codePoint > 0x10ffff ||
          (codePoint >= 0xd800 && codePoint <= 0xdfff)
        ) {
          return match;
        }

        return String.fromCodePoint(codePoint);
      }

      const named = NAMED_ENTITIES[body.toLowerCase()];
      return named === undefined ? match : named;
    }
  );
}

/** Reads one attribute (first occurrence wins, as in HTML). */
export function readAttribute(
  attributes: string,
  name: string
): string | null {
  const pattern =
    /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

  for (const match of attributes.matchAll(pattern)) {
    if (match[1].toLowerCase() !== name) continue;

    const raw = match[2] ?? match[3] ?? match[4];
    return raw === undefined ? null : raw;
  }

  return null;
}

const SOURCE_TAGS: ReadonlySet<string> = new Set(Object.keys(SOURCE_ATTRIBUTE));

type ScannedTag = {
  name: SourceTag;
  /** Raw attribute text between the tag name and the closing ">". */
  attributes: string;
  index: number;
  /** Index just after the closing ">". */
  end: number;
};

function isHtmlSpace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

/**
 * Finds the ">" that closes a tag, starting just after the tag name.
 * Quoted attribute values are skipped, so a ">" inside quotes does not end
 * the tag. Returns -1 if the tag is not closed before the end of the HTML.
 */
function findTagEnd(html: string, from: number): number {
  const n = html.length;
  let i = from;

  while (i < n) {
    const ch = html[i];

    if (ch === ">") return i;

    if (isHtmlSpace(ch) || ch === "/") {
      i++;
      continue;
    }

    // Attribute name (a leading "=" is part of the name, as in HTML).
    i++;
    while (
      i < n &&
      !isHtmlSpace(html[i]) &&
      html[i] !== "/" &&
      html[i] !== ">" &&
      html[i] !== "="
    ) {
      i++;
    }

    let j = i;
    while (isHtmlSpace(html[j])) j++;

    if (html[j] !== "=") {
      i = j;
      continue;
    }

    j++;
    while (isHtmlSpace(html[j])) j++;

    const quote = html[j];

    if (quote === '"' || quote === "'") {
      const close = html.indexOf(quote, j + 1);
      if (close < 0) return -1;
      i = close + 1;
    } else {
      while (j < n && !isHtmlSpace(html[j]) && html[j] !== ">") j++;
      i = j;
    }
  }

  return -1;
}

const SCRIPT_END = /<\/script[\s\/>]/gi;

/**
 * Lists <a>, <iframe>, <embed> and <object> start tags in document order.
 * Quote-aware, and like a browser it ignores anything inside HTML
 * comments, inside <script> elements and inside other tags' attribute
 * values, so markup there cannot become a candidate.
 */
function scanSourceTags(html: string): ScannedTag[] {
  const tags: ScannedTag[] = [];
  const n = html.length;
  let i = html.indexOf("<");

  while (i >= 0) {
    if (html.startsWith("<!--", i)) {
      let close: number;

      if (html.startsWith(">", i + 4)) {
        close = i + 5;
      } else if (html.startsWith("->", i + 4)) {
        close = i + 6;
      } else {
        const k = html.indexOf("-->", i + 4);
        if (k < 0) break; // unclosed comment runs to the end
        close = k + 3;
      }

      i = html.indexOf("<", close);
      continue;
    }

    const next = html[i + 1];

    if (next === "!" || next === "?") {
      const k = html.indexOf(">", i + 2);
      if (k < 0) break;
      i = html.indexOf("<", k + 1);
      continue;
    }

    const isEndTag = next === "/";
    const nameStart = isEndTag ? i + 2 : i + 1;

    if (!/[a-z]/i.test(html[nameStart] ?? "")) {
      i = html.indexOf("<", i + 1);
      continue;
    }

    let nameEnd = nameStart + 1;
    while (
      nameEnd < n &&
      !isHtmlSpace(html[nameEnd]) &&
      html[nameEnd] !== "/" &&
      html[nameEnd] !== ">"
    ) {
      nameEnd++;
    }

    const gt = findTagEnd(html, nameEnd);
    if (gt < 0) break; // unclosed tag runs to the end

    const name = html.slice(nameStart, nameEnd).toLowerCase();
    let resume = gt + 1;

    if (!isEndTag) {
      if (SOURCE_TAGS.has(name)) {
        tags.push({
          name: name as SourceTag,
          attributes: html.slice(nameEnd, gt),
          index: i,
          end: gt + 1,
        });
      } else if (name === "script") {
        SCRIPT_END.lastIndex = gt + 1;
        const scriptEnd = SCRIPT_END.exec(html);
        if (!scriptEnd) break; // unclosed script runs to the end
        resume = scriptEnd.index;
      }
    }

    i = html.indexOf("<", resume);
  }

  return tags;
}

function countPdfMentions(text: string): number {
  return (text.match(/\.pdf\b/gi) || []).length;
}

function scriptText(html: string): string {
  return [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
    .map(match => match[1])
    .join("\n");
}

function emptyDiagnostics(html: string): PdfLinkDiagnostics {
  return {
    htmlLength: html.length,
    candidateSource: "none",
    legacyAnchorCandidates: 0,
    extendedCandidates: 0,
    tagsScanned: { a: 0, iframe: 0, embed: 0, object: 0 },
    urlSources: 0,
    acceptedCandidates: 0,
    viewerUnwrapped: 0,
    viewerRejected: 0,
    rejected: {
      malformed_url: 0,
      non_https: 0,
      untrusted_host: 0,
      credentials_or_port: 0,
      not_pdf_path: 0,
      path_not_allowed: 0,
    },
    pdfPathSourcesRejected: 0,
    pdfMentionsInHtml: countPdfMentions(html),
    pdfMentionsInScripts: countPdfMentions(scriptText(html)),
  };
}

type ViewerUnwrap = {
  /** The inner PDF, only when it may be used. */
  pdf: URL | null;
  /** A ?file= value pointed at a PDF but was not allowed. */
  rejectedPdf: boolean;
};

/**
 * A SEBI page URL (trusted host, https, no credentials or port) may wrap
 * the real PDF in a viewer parameter such as ?file=... The inner URL is
 * returned only when the outer URL is such a SEBI page and the inner URL
 * passes the same strict PDF validation. Otherwise rejectedPdf reports
 * whether a PDF was offered and refused, for the diagnostics only.
 */
function unwrapViewerPdf(outer: URL): ViewerUnwrap {
  const trustedViewer =
    outer.protocol === "https:" &&
    SEBI_HOSTS.has(outer.hostname) &&
    !outer.username &&
    !outer.password &&
    !outer.port;

  let rejectedPdf = false;

  for (const param of VIEWER_FILE_PARAMS) {
    const value = outer.searchParams.get(param);
    if (!value) continue;

    let inner: URL;

    try {
      inner = new URL(value.trim(), outer.href);
    } catch {
      continue; // Ignore malformed inner URLs.
    }

    if (trustedViewer && isAllowedSebiPdfUrl(inner)) {
      return { pdf: inner, rejectedPdf: false };
    }

    if (inner.pathname.toLowerCase().endsWith(".pdf")) rejectedPdf = true;
  }

  return { pdf: null, rejectedPdf };
}

/**
 * Extended scan: <a href>, <iframe src>, <embed src> and <object data>,
 * quoted or unquoted, with entity decoding and SEBI viewer unwrapping.
 * Also fills the diagnostics. Document order, de-duplicated by URL.
 */
function extendedScan(
  html: string,
  baseUrl: URL,
  cleanLabel: (value: string) => string
): PdfLinkExtraction {
  const diagnostics = emptyDiagnostics(html);
  const found = new Map<string, PdfCandidate>();

  for (const tag of scanSourceTags(html)) {
    const tagName = tag.name;
    diagnostics.tagsScanned[tagName]++;

    const rawValue = readAttribute(tag.attributes, SOURCE_ATTRIBUTE[tagName]);
    if (rawValue === null) continue;

    const value = decodeHtmlEntities(rawValue).trim();
    if (!value) continue;

    diagnostics.urlSources++;

    let url: URL;

    try {
      url = new URL(value, baseUrl.href);
    } catch {
      diagnostics.rejected.malformed_url++;
      continue;
    }

    let accepted: URL | null = null;
    const reason = pdfUrlRejectReason(url);

    if (reason === null) {
      accepted = url;
    } else {
      const viewer = unwrapViewerPdf(url);

      if (viewer.pdf) {
        accepted = viewer.pdf;
        diagnostics.viewerUnwrapped++;
      } else {
        diagnostics.rejected[reason]++;

        if (viewer.rejectedPdf) diagnostics.viewerRejected++;

        if (
          url.pathname.toLowerCase().endsWith(".pdf") ||
          viewer.rejectedPdf
        ) {
          diagnostics.pdfPathSourcesRejected++;
        }
      }
    }

    if (!accepted || found.has(accepted.href)) continue;

    const position = tag.index;
    let end = tag.end;
    let inner = "";

    if (tagName === "a") {
      const close = html.slice(end, end + 5000).search(/<\/a>/i);

      if (close >= 0) {
        inner = html.slice(end, end + close);
        end += close + 4;
      }
    } else {
      inner = readAttribute(tag.attributes, "title") ?? "";
    }

    const context = html.slice(
      Math.max(0, position - 250),
      Math.min(html.length, end + 400)
    );

    found.set(accepted.href, {
      url: accepted.href,
      label: cleanLabel(`${inner} ${context}`),
    });
  }

  diagnostics.extendedCandidates = found.size;

  return { candidates: [...found.values()], diagnostics };
}

const LEGACY_ANCHOR_PATTERN =
  /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;

/**
 * The previous extractCandidates() from lib/sebi-ipo-automation.ts
 * (commit 8974de5), kept verbatim so that every page it handled gets
 * exactly the same candidates, labels and order as before.
 *
 * Known legacy limitation (kept on purpose for backward compatibility):
 * this regex does not skip HTML comments or <script> text, so a quoted
 * <a href="...">...</a> written there is still a candidate. Every such URL
 * must still pass isAllowedSebiPdfUrl() here, and fetchPdf() checks it
 * again before any request. Changing this needs real SEBI page evidence.
 */
function legacyAnchorCandidates(
  html: string,
  baseUrl: URL,
  cleanLabel: (value: string) => string
): PdfCandidate[] {
  const links = [...html.matchAll(LEGACY_ANCHOR_PATTERN)];
  const found = new Map<string, PdfCandidate>();

  for (const link of links) {
    try {
      const url = new URL(link[1].replace(/&amp;/gi, "&"), baseUrl.href);

      if (!isAllowedSebiPdfUrl(url)) continue;

      const pos = link.index ?? 0;

      const context = html.slice(
        Math.max(0, pos - 250),
        Math.min(html.length, pos + link[0].length + 400)
      );

      found.set(url.href, {
        url: url.href,
        label: cleanLabel(`${link[2]} ${context}`),
      });
    } catch {
      // Ignore malformed links.
    }
  }

  return [...found.values()];
}

const defaultCleanLabel = (value: string) => value.replace(/\s+/g, " ").trim();

/**
 * Finds allowed SEBI PDF URLs in static HTML.
 *
 * Tier 1: the previous <a href> parser, unchanged. If it finds any
 * candidate, those are returned and nothing else is added, so pages that
 * worked before behave exactly as before.
 *
 * Tier 2 (only when tier 1 finds nothing): <iframe src>, <embed src>,
 * <object data>, unquoted or unclosed anchors and SEBI viewer URLs.
 * Tier 2 is not run at all when tier 1 finds a candidate; the
 * diagnostics then carry only the tier 1 counts (tier 2 counters stay 0).
 *
 * Links created only by JavaScript at runtime cannot be seen.
 */
export function extractPdfCandidates(
  html: string,
  baseUrl: URL,
  cleanLabel: (value: string) => string = defaultCleanLabel
): PdfLinkExtraction {
  const legacy = legacyAnchorCandidates(html, baseUrl, cleanLabel);

  if (legacy.length) {
    const diagnostics = emptyDiagnostics(html);
    diagnostics.candidateSource = "legacy_anchor";
    diagnostics.legacyAnchorCandidates = legacy.length;
    diagnostics.acceptedCandidates = legacy.length;
    return { candidates: legacy, diagnostics };
  }

  const extended = extendedScan(html, baseUrl, cleanLabel);
  const diagnostics = extended.diagnostics;

  diagnostics.legacyAnchorCandidates = 0;
  diagnostics.candidateSource = extended.candidates.length ? "extended" : "none";
  diagnostics.acceptedCandidates = extended.candidates.length;

  return { candidates: extended.candidates, diagnostics };
}

/**
 * Signals for a pdf_not_found result. They describe what the static HTML
 * contained; they do not prove why the PDF was missing.
 */
export function pdfNotFoundSignals(
  diagnostics: PdfLinkDiagnostics
): string[] {
  const signals = ["NO_ALLOWED_SEBI_PDF_LINK"];

  if (diagnostics.pdfPathSourcesRejected > 0) {
    signals.push("PDF_LINKS_PRESENT_BUT_REJECTED_BY_POLICY");
  } else if (diagnostics.pdfMentionsInHtml === 0) {
    signals.push("NO_PDF_REFERENCE_IN_STATIC_HTML");
  } else if (diagnostics.pdfMentionsInScripts > 0) {
    signals.push("PDF_REFERENCE_IN_SCRIPT");
  } else {
    signals.push("PDF_REFERENCE_OUTSIDE_SUPPORTED_TAGS");
  }

  return signals;
}
