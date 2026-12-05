import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chunkPdf,
  estimateTokens,
  MAX_TOKENS_PER_CHUNK,
  PdfPage,
} from "../chunker";
import { reassemblePageText, TextItem } from "../pdf-text";

const words = (text: string) => text.split(/\s+/).filter(Boolean);

/** A paragraph of `n` distinct words, ending in a period. */
const paragraph = (label: string, n: number) =>
  Array.from({ length: n }, (_, i) => `${label}${i}`).join(" ") + ".";

test("splits an oversized section on blank lines", () => {
  // Three ~390-token paragraphs: any two together exceed the 600 cap.
  const text = [
    "1 Coverage Rules",
    paragraph("a", 300),
    "",
    paragraph("b", 300),
    "",
    paragraph("c", 300),
  ].join("\n");

  const chunks = chunkPdf([{ pageNumber: 1, text }], "policy.pdf");

  assert.equal(chunks.length, 3);
  assert.ok(chunks[0]?.content.startsWith("a0 "));
  assert.ok(chunks[1]?.content.startsWith("b0 "));
  assert.ok(chunks[2]?.content.startsWith("c0 "));
  for (const chunk of chunks) {
    assert.equal(chunk.metadata.sectionTitle, "1 Coverage Rules");
    assert.equal(chunk.metadata.totalChunks, 3);
  }
});

test("still splits a long section that has no blank lines", () => {
  // The original bug: with blank lines stripped, a whole section was one chunk.
  const lines = Array.from({ length: 200 }, (_, i) => paragraph(`l${i}x`, 12));
  const chunks = chunkPdf(
    [{ pageNumber: 1, text: lines.join("\n") }],
    "policy.pdf",
  );

  assert.ok(chunks.length > 1, `expected several chunks, got ${chunks.length}`);
  for (const chunk of chunks) {
    assert.ok(estimateTokens(chunk.content) <= MAX_TOKENS_PER_CHUNK);
  }
});

test("never exceeds the 600-token cap, even for one huge sentence", () => {
  const text = Array.from({ length: 2000 }, (_, i) => `w${i}`).join(" ");
  const chunks = chunkPdf([{ pageNumber: 1, text }], "policy.pdf");

  assert.ok(chunks.length >= 4);
  for (const chunk of chunks) {
    assert.ok(estimateTokens(chunk.content) <= MAX_TOKENS_PER_CHUNK);
  }
});

test("honors an exact token counter and limit (embedding model input)", () => {
  const countTokens = (text: string) => words(text).length + 2; // + [CLS]/[SEP]
  const maxTokens = 50;
  const text = [paragraph("p", 120), "", paragraph("q", 30)].join("\n");

  const chunks = chunkPdf([{ pageNumber: 1, text }], "policy.pdf", {
    countTokens,
    maxTokens,
  });

  assert.ok(chunks.length >= 4);
  for (const chunk of chunks) {
    assert.ok(
      countTokens(chunk.content) <= maxTokens,
      `chunk has ${countTokens(chunk.content)} tokens`,
    );
  }
});

test("keeps every word, in order", () => {
  const pages: PdfPage[] = [
    {
      pageNumber: 1,
      text: [paragraph("x", 300), "", paragraph("y", 300)].join("\n"),
    },
    { pageNumber: 2, text: paragraph("z", 500) },
  ];
  const chunks = chunkPdf(pages, "policy.pdf", {
    countTokens: (t) => words(t).length,
    maxTokens: 100,
  });

  const original = pages.flatMap((p) => words(p.text));
  const rebuilt = chunks.flatMap((c) => words(c.content));
  assert.deepEqual(rebuilt, original);
});

test("each chunk cites the page it starts on", () => {
  const pages: PdfPage[] = [
    { pageNumber: 1, text: "1 Immunizations\n" + paragraph("p1w", 300) },
    { pageNumber: 2, text: paragraph("p2w", 300) },
    { pageNumber: 3, text: paragraph("p3w", 300) },
  ];
  const chunks = chunkPdf(pages, "policy.pdf");

  assert.deepEqual(
    chunks.map((c) => c.metadata.pageNumber),
    [1, 2, 3],
  );
  assert.ok(chunks[2]?.content.startsWith("p3w0"));
});

test("small sections stay whole and keep their heading as the title", () => {
  const text = [
    "1 Eligibility",
    "Members aged 40 to 64.",
    "2 Frequency",
    "Once per calendar year.",
  ].join("\n");
  const chunks = chunkPdf([{ pageNumber: 4, text }], "policy.pdf");

  assert.deepEqual(
    chunks.map((c) => [c.metadata.sectionTitle, c.content]),
    [
      ["1 Eligibility", "Members aged 40 to 64."],
      ["2 Frequency", "Once per calendar year."],
    ],
  );
});

test("reassemblePageText marks paragraph gaps with a blank line", () => {
  const item = (str: string, x: number, y: number): TextItem => ({
    str,
    transform: [1, 0, 0, 1, x, y],
  });
  const items = [
    item("line", 72, 700),
    item("First", 30, 700), // same line, further left: must come first
    item("second line", 72, 682),
    item("third line", 72, 664),
    item("New paragraph", 72, 628), // gap of 36 vs normal 18
  ];

  assert.equal(
    reassemblePageText(items),
    "First line\nsecond line\nthird line\n\nNew paragraph",
  );
});
