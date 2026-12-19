/**
 * Known-PDF fallback decision for the SEBI PDF verifier.
 *
 * Pure module (type-only imports), so it can be unit-tested directly.
 * Behaviour is the same as the inline block it replaced in
 * app/api/automation/sebi-pdf-verify/route.ts:
 *   - the fallback runs only for pdf_candidate_scan_incomplete,
 *     pdf_not_found and pdf_fetch_failed
 *   - its result replaces the parser result only when it has a PDF URL
 *     and an issuer match
 * In addition, the detail-page parser diagnostics are always returned,
 * even when the fallback result replaces the parser result.
 */

import type { PdfResult } from "@/lib/sebi-ipo-automation";
import type { PdfLinkDiagnostics } from "@/lib/sebi-pdf-links";

export function shouldTryKnownPdfFallback(status: string): boolean {
  return (
    status === "pdf_candidate_scan_incomplete" ||
    status === "pdf_not_found" ||
    status === "pdf_fetch_failed"
  );
}

export type KnownPdfFallbackResolution = {
  result: PdfResult;
  fallbackUsed: boolean;
  parserLinkDiagnostics: PdfLinkDiagnostics | null;
};

export async function resolveWithKnownPdfFallback(
  parserResult: PdfResult,
  loadKnownPdf: () => Promise<PdfResult | null>
): Promise<KnownPdfFallbackResolution> {
  const parserLinkDiagnostics = parserResult.pdfLinkDiagnostics ?? null;

  if (!shouldTryKnownPdfFallback(parserResult.status)) {
    return { result: parserResult, fallbackUsed: false, parserLinkDiagnostics };
  }

  const knownResult = await loadKnownPdf();

  if (knownResult && knownResult.pdfUrl && knownResult.issuerMatch) {
    return { result: knownResult, fallbackUsed: true, parserLinkDiagnostics };
  }

  return { result: parserResult, fallbackUsed: false, parserLinkDiagnostics };
}
