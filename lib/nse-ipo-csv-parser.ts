
export type NseCsvBoardType = "SME" | "Mainboard";

export type NseCsvVerification = {
  status: "verified" | "not_found" | "conflict";
  ipoType: NseCsvBoardType | null;
  companyName: string | null;
  issueType: string | null;
  typeOfBoard: string | null;
  matchedRows: number;
  message: string;
};

function normalize(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/^\uFEFF/, "")
    .replace(/[^a-z0-9]/g, "");
}

function parseCsvRows(csv: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let insideQuotes = false;

  for (let i = 0; i < csv.length; i++) {
    const char = csv[i];

    if (char === '"') {
      if (insideQuotes && csv[i + 1] === '"') {
        field += '"';
        i++;
      } else {
        insideQuotes = !insideQuotes;
      }
      continue;
    }

    if (char === "," && !insideQuotes) {
      row.push(field);
      field = "";
      continue;
    }

    if ((char === "\n" || char === "\r") && !insideQuotes) {
      if (char === "\r" && csv[i + 1] === "\n") i++;

      row.push(field);
      if (row.some((cell) => cell.trim() !== "")) rows.push(row);

      row = [];
      field = "";
      continue;
    }

    field += char;
  }

  if (insideQuotes) {
    throw new Error("CSV contains an unclosed quoted field.");
  }

  row.push(field);
  if (row.some((cell) => cell.trim() !== "")) rows.push(row);

  return rows;
}

function getBoardType(value: string): NseCsvBoardType | null {
  const board = normalize(value);

  if (board === "mainboard") return "Mainboard";
  if (board === "smeboard" || board === "sme") return "SME";

  return null;
}

export function verifyNseIpoBoardFromCsv(
  csvText: string,
  expectedCompanyName: string
): NseCsvVerification {
  try {
    if (!csvText.trim() || !expectedCompanyName.trim()) {
      throw new Error("CSV data or company name is empty.");
    }

    const rows = parseCsvRows(csvText);

    if (rows.length < 2) {
      throw new Error("CSV does not contain any data rows.");
    }

    const headers = rows[0].map(normalize);

    const companyIndex = headers.indexOf("nameofcompany");
    const issueIndex = headers.indexOf("typeofissue");
    const boardIndex = headers.indexOf("typeofboard");

    if (
      companyIndex === -1 ||
      issueIndex === -1 ||
      boardIndex === -1
    ) {
      throw new Error("Required NSE CSV columns are missing.");
    }

    const expected = normalize(expectedCompanyName);

    const matches = rows.slice(1).filter((row) => {
      return normalize(row[companyIndex] ?? "") === expected;
    });

    if (matches.length === 0) {
      return {
        status: "not_found",
        ipoType: null,
        companyName: null,
        issueType: null,
        typeOfBoard: null,
        matchedRows: 0,
        message: "Exact company name was not found in NSE CSV.",
      };
    }

    const validRows = matches.filter(
      (row) => normalize(row[issueIndex] ?? "") === "ipo"
    );

    if (validRows.length === 0) {
      return {
        status: "conflict",
        ipoType: null,
        companyName: matches[0][companyIndex] ?? null,
        issueType: matches[0][issueIndex] ?? null,
        typeOfBoard: matches[0][boardIndex] ?? null,
        matchedRows: matches.length,
        message: "Company matched, but NSE issue type is not IPO.",
      };
    }

    const boardTypes = validRows.map((row) =>
      getBoardType(row[boardIndex] ?? "")
    );

    if (boardTypes.some((type) => type === null)) {
      return {
        status: "conflict",
        ipoType: null,
        companyName: validRows[0][companyIndex] ?? null,
        issueType: validRows[0][issueIndex] ?? null,
        typeOfBoard: validRows[0][boardIndex] ?? null,
        matchedRows: validRows.length,
        message: "NSE board type is missing or unsupported.",
      };
    }

    const uniqueTypes = [...new Set(boardTypes)];

    if (uniqueTypes.length !== 1) {
      return {
        status: "conflict",
        ipoType: null,
        companyName: validRows[0][companyIndex] ?? null,
        issueType: "IPO",
        typeOfBoard: null,
        matchedRows: validRows.length,
        message: "NSE CSV contains conflicting board types.",
      };
    }

    const ipoType = uniqueTypes[0] as NseCsvBoardType;

    return {
      status: "verified",
      ipoType,
      companyName: validRows[0][companyIndex] ?? null,
      issueType: "IPO",
      typeOfBoard: validRows[0][boardIndex] ?? null,
      matchedRows: validRows.length,
      message: "Exact company match and IPO board type verified from NSE CSV.",
    };
  } catch (error) {
    return {
      status: "conflict",
      ipoType: null,
      companyName: null,
      issueType: null,
      typeOfBoard: null,
      matchedRows: 0,
      message:
        error instanceof Error
          ? error.message
          : "NSE CSV verification failed.",
    };
  }
}
