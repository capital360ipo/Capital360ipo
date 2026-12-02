/**
 * Strict issuer matching:
 * - Ignore legal suffixes such as Limited / Ltd.
 * - Require at least two distinctive issuer-name tokens.
 * - Require the complete issuer name in the correct order.
 * - Check only the beginning of the PDF, where issuer identity
 *   is expected to appear.
 *
 * PDF filename is deliberately NOT used as issuer proof.
 */
function isPdfIssuerMatch(
  companyName: string,
  pdfText: string
): boolean {
  const companyTokens = normalizeIssuerTokens(companyName);

  // A single distinctive token is not enough for safe matching.
  if (companyTokens.length < 2) return false;

  const issuerPhrase = companyTokens.join(" ");

  // Inspect the beginning of the PDF, not arbitrary references
  // buried deep inside the document.
  const openingText = pdfText.slice(0, 30_000);

  const normalizedOpeningText = ` ${openingText
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()} `;

  return normalizedOpeningText.includes(` ${issuerPhrase} `);
}
