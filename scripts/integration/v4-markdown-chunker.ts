import assert from "node:assert/strict";
import { chunkKnowledge } from "../../packages/server/src/storage/markdown-chunker.js";

const markdown = [
  "An introduction.", "",
  "# Overview", "Topic before subsections.", "",
  "Details", "---", "First result.", "",
  "~~~md", "### A fenced example heading", "~~~", "",
  "## Details", "The second result. More evidence. Omit this sentence.", "",
  "Next topic", "===", "Back to the top level.", "",
].join("\r\n");
const { firstHeading, sections } = chunkKnowledge(markdown, true);
assert.equal(firstHeading, "Overview");
assert.deepEqual(sections.map(({ sectionPath }) => sectionPath), ["正文", "Overview", "Overview > Details", "Overview > Details", "Next topic"]);
assert.match(sections[2]!.text, /### A fenced example heading/u);
assert(!sections.some(({ title }) => title === "A fenced example heading"));
assert(!sections.some(({ text }) => text.includes("\r")));
assert.equal(sections[3]!.summary, "The second result. More evidence.");
assert.equal(sections[2]!.summary, "First result.");

const symbols = "空表🧪".repeat(2300);
const long = chunkKnowledge("# Wide section\n" + symbols, true).sections;
assert(long.length > 1);
assert(long.every(({ sectionPath, text }) => sectionPath === "Wide section" &&
  !/[\ud800-\udfff]/u.test(text) && Buffer.byteLength(text) <= 6 * 1024));
assert.equal(long.map(({ text }) => text).join("").replace(/^# Wide section\n/u, ""), symbols);

const ascii = chunkKnowledge("a".repeat(4500), false).sections;
assert.deepEqual(ascii.map(({ text }) => text.length), [4000, 500]);

const plain = chunkKnowledge("# This is text\n\nSimple note", false);
assert.equal(plain.firstHeading, undefined);
assert.equal(plain.sections.length, 1);
assert.match(plain.sections[0]!.text, /^# This is text/u);
assert.deepEqual(chunkKnowledge("\n \t\n", true).sections, []);
console.log("V4 Markdown chunking: ATX, Setext, nested and repeated headings, fenced code, plain text, and UTF-8 split bounds passed.");
