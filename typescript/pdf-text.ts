/**
 * pdf-text.ts
 *
 * Turns pdfjs positioned text items into plain text lines for chunker.ts.
 *
 * Paragraph breaks matter: chunker.ts splits oversized sections on blank
 * lines, so a blank line is emitted wherever the vertical gap between two
 * lines is clearly larger than the page's normal line spacing.
 */

// Minimal type for pdfjs text items
export interface TextItem {
  str: string;
  transform: number[];
}

/** A gap this many times the page's typical line gap starts a new paragraph. */
const PARAGRAPH_GAP_RATIO = 1.5;

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? 0;
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
};

/**
 * Groups items that share a Y coordinate into lines (top to bottom, left to
 * right) and inserts a blank line at paragraph gaps.
 */
export const reassemblePageText = (items: TextItem[]): string => {
  if (!items || items.length === 0) return "";

  const lineMap = new Map<number, { x: number; str: string }[]>();

  for (const item of items) {
    if (!item.str) continue;
    const yKey = Math.round((item.transform[5] ?? 0) / 2) * 2;
    const parts = lineMap.get(yKey) ?? [];
    parts.push({ x: item.transform[4] ?? 0, str: item.str });
    lineMap.set(yKey, parts);
  }

  const lines = Array.from(lineMap.entries())
    .sort(([a], [b]) => b - a)
    .map(([y, parts]) => ({
      y,
      text: parts
        .sort((a, b) => a.x - b.x)
        .map((p) => p.str)
        .join(" ")
        .replace(/\s+/g, " ")
        .trim(),
    }))
    .filter((line) => line.text.length > 0);

  const gaps: number[] = [];
  for (let i = 1; i < lines.length; i++) {
    gaps.push((lines[i - 1]?.y ?? 0) - (lines[i]?.y ?? 0));
  }
  const typicalGap = median(gaps);

  const output: string[] = [];
  lines.forEach((line, i) => {
    const gap = gaps[i - 1];
    if (
      gap !== undefined &&
      typicalGap > 0 &&
      gap > typicalGap * PARAGRAPH_GAP_RATIO
    ) {
      output.push("");
    }
    output.push(line.text);
  });

  return output.join("\n");
};
