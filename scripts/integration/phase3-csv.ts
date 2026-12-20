import assert from "node:assert/strict";
import {
  CSV_MAX_TEXT_LENGTH,
  CSV_PREVIEW_COLUMN_LIMIT,
  CSV_PREVIEW_ROW_LIMIT,
  boundedTextPreview,
  buildCsvTableView,
  compareCsvHeaders,
  containsBinary,
  isCsvPath,
  isSpreadsheetFormula,
  parseCsv,
  safeCsvDownloadText,
} from "../../packages/web/src/stage/delivery-csv.js";

const quoted = "\uFEFFid,name,note\r\n1,\"Dawn, A\",\"line 1\r\nline 2\"\r\n2,\"\",\"He said \"\"hi\"\"\"\r\n";
const parsedQuoted = parseCsv(quoted);
if (!parsedQuoted.ok) throw new Error("quoted CSV must parse: " + parsedQuoted.error);
assert.equal(parsedQuoted.data.bom, true);
assert.equal(parsedQuoted.data.eol, "crlf");
assert.deepEqual(parsedQuoted.data.rows, [
  ["id", "name", "note"],
  ["1", "Dawn, A", "line 1\r\nline 2"],
  ["2", "", 'He said "hi"'],
]);

assert.equal(parseCsv('a,b\n"unclosed,value').ok, false);
assert.equal(parseCsv("a,b\n1,\0").ok, false);
assert.equal(parseCsv("a".repeat(CSV_MAX_TEXT_LENGTH + 1)).ok, false);

assert.deepEqual(compareCsvHeaders(["id", "name", "status", "note", "note"], ["id", "name", "legacy", "note"]), {
  added: [{ label: "status", column: 3 }, { label: "note", column: 5 }],
  missing: [{ label: "legacy", column: 3 }],
  same: false,
});
assert.equal(compareCsvHeaders(["id", "name"], ["id", "name"]).same, true);

assert.equal(compareCsvHeaders(["name", "id"], ["id", "name"]).same, false);
assert.equal(parseCsv('id,name\n1,"a"b').ok, false);
assert.equal(parseCsv('id,name\n1,a"b').ok, false);
const emptyCell = parseCsv('name\n""\n');
assert(emptyCell.ok);
assert.deepEqual(emptyCell.data.rows, [["name"], [""]]);
const previous = parseCsv("id,name\n1,Dawn\n");
const current = parseCsv("id,name,status\n1,Dawn,ok\n");
if (!previous.ok || !current.ok) throw new Error("comparison CSV fixtures must parse");
const currentTable = buildCsvTableView(current.data, previous.data, "current");
assert.equal(currentTable.columns[2]?.diff, "added");
assert.equal(currentTable.rows[0]?.[2]?.text, "ok");
const missingTable = buildCsvTableView(previous.data, current.data, "current");
assert.equal(missingTable.columns[2]?.diff, "missing");
assert.equal(missingTable.rows[0]?.[2]?.absent, true);
const previousTable = buildCsvTableView(previous.data, current.data, "previous");
assert.equal(previousTable.columns[2]?.diff, "added");
assert.equal(previousTable.rows[0]?.[2]?.absent, true);

assert.equal(isSpreadsheetFormula("=SUM(A1:A2)"), true);
assert.equal(isSpreadsheetFormula("  +cmd|' /C calc'!A0"), true);
assert.equal(isSpreadsheetFormula("\t=1+1"), true);
assert.equal(isSpreadsheetFormula("safe"), false);
const formulaText = 'id,value\r\n1,=1+1\r\n2,"=HYPERLINK(""https://example.invalid"")"\r\n';
const parsedFormula = parseCsv(formulaText);
if (!parsedFormula.ok) throw new Error("formula CSV fixture must parse");
const safeFormulaText = safeCsvDownloadText(parsedFormula.data, formulaText);
assert(safeFormulaText.includes("1,'=1+1"));
assert(safeFormulaText.includes('"\'=HYPERLINK(""https://example.invalid"")"'));
const plainText = "id,value\r\n1,ok\r\n";
const parsedPlain = parseCsv(plainText);
if (!parsedPlain.ok) throw new Error("plain CSV fixture must parse");
assert.equal(safeCsvDownloadText(parsedPlain.data, plainText), plainText);

const header = Array.from({ length: CSV_PREVIEW_COLUMN_LIMIT + 1 }, (_, index) => `c${index + 1}`).join(",");
const manyRows = Array.from({ length: CSV_PREVIEW_ROW_LIMIT + 1 }, (_, index) => `r${index + 1}`).join("\n");
const parsedLarge = parseCsv(`${header}\n${manyRows}`);
if (!parsedLarge.ok) throw new Error("large CSV fixture must parse");
const largeTable = buildCsvTableView(parsedLarge.data, undefined, "current");
assert.equal(largeTable.fileColumns, CSV_PREVIEW_COLUMN_LIMIT + 1);
assert.equal(largeTable.shownColumns, CSV_PREVIEW_COLUMN_LIMIT);
assert.equal(largeTable.truncatedColumns, true);
assert.equal(largeTable.totalRows, CSV_PREVIEW_ROW_LIMIT + 1);
assert.equal(largeTable.shownRows, CSV_PREVIEW_ROW_LIMIT);
assert.equal(largeTable.truncatedRows, true);
assert.equal(largeTable.unevenRows, CSV_PREVIEW_ROW_LIMIT + 1);

assert.equal(isCsvPath("exports/result.CSV"), true);
assert.equal(isCsvPath("exports/result.txt"), false);
assert.equal(containsBinary("a\0b"), true);
assert.equal(containsBinary("a\tb\r\n"), false);
assert.deepEqual(boundedTextPreview("abcdef", 4), { text: "abcd", truncated: true, totalLength: 6 });

console.log("Phase 3 CSV pure helpers passed BOM/CRLF, quotes, embedded newlines, header diffs, formula escaping and preview limits.");
