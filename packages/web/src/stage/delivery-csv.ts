export const CSV_PREVIEW_ROW_LIMIT = 100;
export const CSV_PREVIEW_COLUMN_LIMIT = 40;
export const CSV_PREVIEW_CELL_LIMIT = 2_000;
export const CSV_TEXT_PREVIEW_LIMIT = 20_000;
export const CSV_MAX_TEXT_LENGTH = 300_000;

export type CsvLineEnding = "crlf" | "lf" | "cr" | "none";
export type CsvDiffKind = "added" | "missing";

export interface ParsedCsv {
  rows: string[][];
  bom: boolean;
  eol: CsvLineEnding;
}

export type CsvParseResult =
  | { ok: true; data: ParsedCsv }
  | { ok: false; error: string };

export interface CsvHeaderChange {
  label: string;
  column: number;
}

export interface CsvHeaderComparison {
  added: CsvHeaderChange[];
  missing: CsvHeaderChange[];
  same: boolean;
}

export interface CsvColumnView {
  key: string;
  label: string;
  sourceIndex?: number;
  diff?: CsvDiffKind;
}

export interface CsvCellView {
  text: string;
  empty: boolean;
  truncated: boolean;
  originalLength: number;
  formula: boolean;
  absent: boolean;
  diff?: CsvDiffKind;
}

export interface CsvTableView {
  columns: CsvColumnView[];
  rows: CsvCellView[][];
  totalRows: number;
  fileColumns: number;
  viewColumns: number;
  shownRows: number;
  shownColumns: number;
  truncatedRows: boolean;
  truncatedColumns: boolean;
  hasFormulas: boolean;
  unevenRows: number;
}

export interface TextPreview {
  text: string;
  truncated: boolean;
  totalLength: number;
}

export function isCsvPath(path: string): boolean {
  return /\.csv$/iu.test(path.trim());
}

export function containsBinary(text: string): boolean {
  return text.includes("\0") || /[\u0001-\u0008\u000B\u000C\u000E-\u001F]/u.test(text);
}

export function boundedTextPreview(text: string, limit = CSV_TEXT_PREVIEW_LIMIT): TextPreview {
  return text.length > limit
    ? { text: text.slice(0, limit), truncated: true, totalLength: text.length }
    : { text, truncated: false, totalLength: text.length };
}

export function isSpreadsheetFormula(value: string): boolean {
  return /^[\t\r]/u.test(value) || /^[\u0000-\u0020]*[=+\-@]/u.test(value);
}

export function parseCsv(text: string): CsvParseResult {
  if (text.length > CSV_MAX_TEXT_LENGTH) {
    return { ok: false, error: `文件超过 ${CSV_MAX_TEXT_LENGTH.toLocaleString("en-US")} 字符上限，未解析。` };
  }
  if (containsBinary(text)) return { ok: false, error: "文件包含二进制字符，无法按 CSV 解析。" };
  const bom = text.charCodeAt(0) === 0xfeff;
  const source = bom ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let quotedField = false;
  let eol: CsvLineEnding = "none";
  let index = 0;
  while (index < source.length) {
    const char = source[index]!;
    if (inQuotes) {
      if (char === '"') {
        if (source[index + 1] === '"') {
          field += '"';
          index += 2;
          continue;
        }
        inQuotes = false;
        index += 1;
        continue;
      }
      field += char;
      index += 1;
      continue;
    }
    if (quotedField && char !== "," && char !== "\r" && char !== "\n") {
      return { ok: false, error: "CSV 引号结束后有多余字符。" };
    }
    if (char === '"') {
      if (field.length) return { ok: false, error: "CSV 字段中的引号没有转义。" };
      inQuotes = true;
      quotedField = true;
      index += 1;
      continue;
    }
    if (char === ",") {
      row.push(field);
      field = "";
      quotedField = false;
      index += 1;
      continue;
    }
    if (char === "\r" || char === "\n") {
      const crlf = char === "\r" && source[index + 1] === "\n";
      if (eol === "none") eol = crlf ? "crlf" : char === "\r" ? "cr" : "lf";
      row.push(field);
      field = "";
      quotedField = false;
      rows.push(row);
      row = [];
      index += crlf ? 2 : 1;
      continue;
    }
    field += char;
    index += 1;
  }
  if (inQuotes) return { ok: false, error: "CSV 中存在未闭合的引号。" };
  if (field.length > 0 || row.length > 0 || quotedField) {
    row.push(field);
    rows.push(row);
  }
  return { ok: true, data: { rows, bom, eol } };
}

function headerCounts(values: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return counts;
}

export function displayCsvHeader(label: string, column: number): string {
  return label.trim() ? label : `第 ${column} 列`;
}

export function compareCsvHeaders(currentHeader: readonly string[], previousHeader: readonly string[]): CsvHeaderComparison {
  const previousCounts = headerCounts(previousHeader);
  const currentCounts = headerCounts(currentHeader);
  const seenCurrent = new Map<string, number>();
  const added: CsvHeaderChange[] = [];
  currentHeader.forEach((label, index) => {
    const occurrence = (seenCurrent.get(label) ?? 0) + 1;
    seenCurrent.set(label, occurrence);
    if (occurrence > (previousCounts.get(label) ?? 0)) added.push({ label, column: index + 1 });
  });
  const seenPrevious = new Map<string, number>();
  const missing: CsvHeaderChange[] = [];
  previousHeader.forEach((label, index) => {
    const occurrence = (seenPrevious.get(label) ?? 0) + 1;
    seenPrevious.set(label, occurrence);
    if (occurrence > (currentCounts.get(label) ?? 0)) missing.push({ label, column: index + 1 });
  });
  return { added, missing, same: currentHeader.length === previousHeader.length && currentHeader.every((label, i) => label === previousHeader[i]) };
}

export function buildCsvTableView(
  active: ParsedCsv,
  other: ParsedCsv | undefined,
  role: "current" | "previous",
): CsvTableView {
  const header = active.rows[0] ?? [];
  const otherHeader = other?.rows[0] ?? [];
  const canCompare = !!other && active.rows.length > 0 && other.rows.length > 0;
  const otherCounts = headerCounts(otherHeader);
  const activeCounts = headerCounts(header);
  const seenActive = new Map<string, number>();
  const columns: CsvColumnView[] = header.map((label, index) => {
    const occurrence = (seenActive.get(label) ?? 0) + 1;
    seenActive.set(label, occurrence);
    const extra = canCompare && occurrence > (otherCounts.get(label) ?? 0);
    const diff = extra ? (role === "current" ? "added" : "missing") : undefined;
    return {
      key: `${label}#${occurrence}`,
      label: displayCsvHeader(label, index + 1),
      sourceIndex: index,
      ...(diff && { diff }),
    };
  });
  if (canCompare) {
    const seenOther = new Map<string, number>();
    otherHeader.forEach((label, index) => {
      const occurrence = (seenOther.get(label) ?? 0) + 1;
      seenOther.set(label, occurrence);
      if (occurrence > (activeCounts.get(label) ?? 0)) {
        columns.push({
          key: `absent:${label}#${occurrence}`,
          label: displayCsvHeader(label, index + 1),
          diff: role === "current" ? "missing" : "added",
        });
      }
    });
  }
  const dataRows = active.rows.slice(1);
  const shownColumns = columns.slice(0, CSV_PREVIEW_COLUMN_LIMIT);
  const shownDataRows = dataRows.slice(0, CSV_PREVIEW_ROW_LIMIT);
  const rows = shownDataRows.map((row) => shownColumns.map((column) => {
    if (column.sourceIndex === undefined) {
      return {
        text: "", empty: true, truncated: false, originalLength: 0, formula: false, absent: true,
        ...(column.diff && { diff: column.diff }),
      };
    }
    const raw = row[column.sourceIndex] ?? "";
    const truncated = raw.length > CSV_PREVIEW_CELL_LIMIT;
    return {
      text: truncated ? raw.slice(0, CSV_PREVIEW_CELL_LIMIT) : raw,
      empty: raw.length === 0,
      truncated,
      originalLength: raw.length,
      formula: isSpreadsheetFormula(raw),
      absent: false,
      ...(column.diff && { diff: column.diff }),
    };
  }));
  return {
    columns: shownColumns,
    rows,
    totalRows: dataRows.length,
    fileColumns: header.length,
    viewColumns: columns.length,
    shownRows: shownDataRows.length,
    shownColumns: shownColumns.length,
    truncatedRows: dataRows.length > shownDataRows.length,
    truncatedColumns: columns.length > shownColumns.length,
    unevenRows: dataRows.reduce((n, row) => n + Number(row.length !== header.length), 0),
    hasFormulas: active.rows.some((row) => row.some(isSpreadsheetFormula)),
  };
}

function encodeCsvField(value: string): string {
  return /[",\r\n]/u.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

export function safeCsvDownloadText(parsed: ParsedCsv, originalText: string): string {
  if (!parsed.rows.some((row) => row.some(isSpreadsheetFormula))) return originalText;
  const eol = parsed.eol === "crlf" ? "\r\n" : parsed.eol === "cr" ? "\r" : "\n";
  const body = parsed.rows.map((row) => row.map((cell) => {
    const safe = isSpreadsheetFormula(cell) ? `'${cell}` : cell;
    return encodeCsvField(safe);
  }).join(",")).join(eol);
  const trailing = /(?:\r\n|\r|\n)$/u.test(originalText) ? eol : "";
  return `${parsed.bom ? "\uFEFF" : ""}${body}${trailing}`;
}
