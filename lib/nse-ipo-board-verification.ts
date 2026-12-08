import "server-only";

export type NseBoardType = "SME" | "Mainboard";

export type NseBoardVerification = {
  status: "verified" | "not_found" | "conflict" | "source_unavailable";
  ipoType: NseBoardType | null;
  sourceUrl: string;
  companyName: string | null;
  issueType: string | null;
  typeOfBoard: string | null;
  verifiedAt: string | null;
  message: string;
};

const NSE_URL =
  "https://www.nseindia.in/companies-listing/corporate-public-issue-advertisements";

const MAX_HTML_SIZE = 10 * 1024 * 1024;

function cleanHtml(value: string): string {
  return value
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) =>
      String.fromCodePoint(Number(n))
    )
    .replace(/&#x([0-9a-f]+);/gi, (_, n) =>
      String.fromCodePoint(parseInt(n, 16))
    )
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeCompany(value: string): string {
  const ignored = new Set([
    "limited",
    "ltd",
    "private",
    "pvt",
    "company",
    "co",
    "incorporated",
    "inc",
    "corporation",
    "corp",
  ]);

  return value
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .filter(word => word.length > 1 && !ignored.has(word))
    .join(" ")
    .trim();
}

function result(
  status: NseBoardVerification["status"],
  message: string
): NseBoardVerification {
  return {
    status,
    ipoType: null,
    sourceUrl: NSE_URL,
    companyName: null,
    issueType: null,
    typeOfBoard: null,
    verifiedAt: null,
    message,
  };
}

export async function verifyNseIpoBoardType(
  expectedCompanyName: string
): Promise<NseBoardVerification> {
  try {
    const expected = normalizeCompany(expectedCompanyName);

    if (expected.length < 8) {
      return result("not_found", "Company name is not specific enough.");
    }

    const response = await fetch(NSE_URL, {
      cache: "no-store",
      redirect: "follow",
      signal: AbortSignal.timeout(15000),
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; Capital360IPO/1.0)",
        Accept: "text/html,application/xhtml+xml",
        Referer: "https://www.nseindia.in/",
      },
    });

    if (!response.ok) {
      return result(
        "source_unavailable",
        `NSE returned HTTP ${response.status}.`
      );
    }

    const finalUrl = new URL(response.url);

    if (
      finalUrl.protocol !== "https:" ||
      !["nseindia.in", "www.nseindia.in"].includes(finalUrl.hostname)
    ) {
      return result("source_unavailable", "Unexpected NSE redirect.");
    }

    const size = Number(response.headers.get("content-length") || 0);

    if (size > MAX_HTML_SIZE) {
      return result("source_unavailable", "NSE page is too large.");
    }

    const html = await response.text();

    if (!html || html.length > MAX_HTML_SIZE) {
      return result("source_unavailable", "NSE page content is invalid.");
    }

    const normalizedHtml = html.toLowerCase();

    if (
      !normalizedHtml.includes("name of the company") ||
      !normalizedHtml.includes("type of issue") ||
      !normalizedHtml.includes("type of board")
    ) {
      return result(
        "source_unavailable",
        "Expected NSE advertisement table was not found."
      );
    }

    const rows = html.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) || [];

    const matches: Array<{
      companyName: string;
      issueType: string;
      typeOfBoard: string;
      ipoType: NseBoardType | null;
    }> = [];

    for (const row of rows) {
      const cells = [
        ...row.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi),
      ].map(cell => cleanHtml(cell[1]));

      if (cells.length < 3) continue;

      const companyName = cells[0];
      const issueType = cells[1];
      const typeOfBoard = cells[2];

      if (!companyName || !issueType || !typeOfBoard) continue;

      if (normalizeCompany(companyName) !== expected) continue;

      if (issueType.trim().toUpperCase() !== "IPO") continue;

      const board = typeOfBoard.trim().toUpperCase();

      let ipoType: NseBoardType | null = null;

      if (board === "MAIN BOARD" || board === "MAINBOARD") {
        ipoType = "Mainboard";
      } else if (board === "SME BOARD") {
        ipoType = "SME";
      }

      matches.push({
        companyName,
        issueType,
        typeOfBoard,
        ipoType,
      });
    }

    if (!matches.length) {
      return result(
        "not_found",
        "No exact company match with an IPO advertisement was found."
      );
    }

    // Any unsupported board value makes the result ambiguous.
    if (matches.some(item => item.ipoType === null)) {
      return result(
        "conflict",
        "An exact IPO company match was found, but its board type is ambiguous."
      );
    }

    const distinctTypes = [
      ...new Set(matches.map(item => item.ipoType)),
    ];

    if (distinctTypes.length !== 1) {
      return result(
        "conflict",
        "NSE returned conflicting board types for the company."
      );
    }

    const matched = matches[0];

    if (!matched || !matched.ipoType) {
      return result("not_found", "No usable NSE record was found.");
    }

    return {
      status: "verified",
      ipoType: matched.ipoType,
      sourceUrl: NSE_URL,
      companyName: matched.companyName,
      issueType: matched.issueType,
      typeOfBoard: matched.typeOfBoard,
      verifiedAt: new Date().toISOString(),
      message: "Exact company and IPO board matched on NSE.",
    };
  } catch (error) {
    console.error("NSE board verification failed:", error);

    return result(
      "source_unavailable",
      "NSE board verification could not be completed."
    );
  }
}
