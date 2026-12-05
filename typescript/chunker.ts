/**
 * chunker.ts
 *
 * Section-aware chunking utility for payer policy PDFs.
 *
 * Responsibility: Take raw extracted PDF text and split it into
 * semantically meaningful chunks that preserve citation metadata
 * (source PDF, page number, section title).
 *
 * Called by: ingest.ts (one-time ingestion pipeline)
 * Output consumed by: PayerRequirementsTool.ts (via Chroma vectordb)
 *
 * Why section-aware instead of fixed-size?
 * Payer PDFs are legal documents. A fixed 500-token chunk will routinely
 * split a rule mid-clause. A bad chunk = a bad citation = a wrong billing
 * decision. We split on document structure first, enforce a size ceiling second.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PdfPage {
  pageNumber: number;
  text: string;
}

export interface Chunk {
  content: string;
  metadata: {
    sourcePdf: string;
    pageNumber: number;
    sectionTitle: string;
    chunkIndex: number;
    totalChunks: number;
  };
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/** Hard cap on chunk size, measured with estimateTokens. */
export const MAX_TOKENS_PER_CHUNK = 600;

export const estimateTokens = (text: string): number => {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return Math.ceil(trimmed.split(/\s+/).length * 1.3);
};

export interface ChunkOptions {
  /**
   * Exact token counter for the embedding model (see embedding.ts). When given,
   * every chunk must also satisfy countTokens(chunk) <= maxTokens, so the
   * model embeds the whole chunk instead of truncating it.
   */
  countTokens?: (text: string) => number;
  /** Limit applied to countTokens. Defaults to MAX_TOKENS_PER_CHUNK. */
  maxTokens?: number;
}

// ---------------------------------------------------------------------------
// Section Detection
// ---------------------------------------------------------------------------

const SECTION_HEADING_PATTERNS: RegExp[] = [
  /^\d+(\.\d+)*\s+[A-Z].{3,}/,
  /^Section\s+(I{1,3}|IV|V|VI{0,3}|IX|X)\b.*/i,
  /^[A-Z]\.\s+[A-Z].{3,}/,
  /^[A-Z][A-Z\s]{5,}$/,
  /^.{5,60}:$/,
];

const isSectionHeading = (line: string): boolean => {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length < 4) return false;
  return SECTION_HEADING_PATTERNS.some((pattern) => pattern.test(trimmed));
};

// ---------------------------------------------------------------------------
// Core Chunking Logic
// ---------------------------------------------------------------------------

interface Line {
  text: string;
  pageNumber: number;
}

/** A piece of section text, with the separator that joins it to the previous piece. */
interface Unit {
  text: string;
  pageNumber: number;
  separator: string;
}

const makeFits = (options: ChunkOptions) => {
  const { countTokens, maxTokens = MAX_TOKENS_PER_CHUNK } = options;
  return (text: string): boolean =>
    estimateTokens(text) <= MAX_TOKENS_PER_CHUNK &&
    (!countTokens || countTokens(text) <= maxTokens);
};

/**
 * Splits text that is too large on its own into pieces that each fit,
 * trying sentence boundaries first, then words, then characters.
 */
const splitOversized = (
  text: string,
  pageNumber: number,
  separator: string,
  fits: (text: string) => boolean,
): Unit[] => {
  if (fits(text)) return [{ text, pageNumber, separator }];

  const sentences = text.split(/(?<=[.!?;])\s+/).filter((s) => s.length > 0);
  if (sentences.length > 1) {
    return sentences.flatMap((sentence, i) =>
      splitOversized(sentence, pageNumber, i === 0 ? separator : " ", fits),
    );
  }

  const words = text.split(/\s+/).filter((w) => w.length > 0);
  if (words.length > 1) {
    const mid = Math.ceil(words.length / 2);
    return [
      ...splitOversized(
        words.slice(0, mid).join(" "),
        pageNumber,
        separator,
        fits,
      ),
      ...splitOversized(words.slice(mid).join(" "), pageNumber, " ", fits),
    ];
  }

  if (text.length > 1) {
    const mid = Math.ceil(text.length / 2);
    return [
      ...splitOversized(text.slice(0, mid), pageNumber, separator, fits),
      ...splitOversized(text.slice(mid), pageNumber, "", fits),
    ];
  }

  return [{ text, pageNumber, separator }];
};

/**
 * Breaks a section into units no larger than the limit, preferring paragraph
 * boundaries (blank lines), then line boundaries, then sentences and words.
 */
const toUnits = (lines: Line[], fits: (text: string) => boolean): Unit[] => {
  const paragraphs: Line[][] = [];
  let current: Line[] = [];
  for (const line of lines) {
    if (line.text.trim() === "") {
      if (current.length > 0) paragraphs.push(current);
      current = [];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) paragraphs.push(current);

  const units: Unit[] = [];
  for (const paragraph of paragraphs) {
    const first = paragraph[0];
    if (!first) continue;
    const text = paragraph.map((l) => l.text.trim()).join("\n");

    if (fits(text)) {
      units.push({ text, pageNumber: first.pageNumber, separator: "\n\n" });
      continue;
    }

    paragraph.forEach((line, i) => {
      units.push(
        ...splitOversized(
          line.text.trim(),
          line.pageNumber,
          i === 0 ? "\n\n" : "\n",
          fits,
        ),
      );
    });
  }

  return units;
};

const splitSectionIntoChunks = (
  lines: Line[],
  sectionTitle: string,
  sourcePdf: string,
  fits: (text: string) => boolean,
): Chunk[] => {
  const units = toUnits(lines, fits);
  const pieces: { content: string; pageNumber: number }[] = [];
  let current: { content: string; pageNumber: number } | null = null;

  for (const unit of units) {
    if (current) {
      const combined = `${current.content}${unit.separator}${unit.text}`;
      if (fits(combined)) {
        current.content = combined;
        continue;
      }
      pieces.push(current);
    }
    current = { content: unit.text, pageNumber: unit.pageNumber };
  }
  if (current) pieces.push(current);

  const totalChunks = pieces.length;
  return pieces.map((piece, index) => ({
    content: piece.content,
    metadata: {
      sourcePdf,
      pageNumber: piece.pageNumber,
      sectionTitle,
      chunkIndex: index,
      totalChunks,
    },
  }));
};

// ---------------------------------------------------------------------------
// Main Export
// ---------------------------------------------------------------------------

/**
 * Splits extracted PDF pages into section-aware chunks. Every chunk is at most
 * MAX_TOKENS_PER_CHUNK by estimate and, when options.countTokens is given, at
 * most options.maxTokens by that counter. Each chunk's pageNumber is the page
 * its first line came from.
 */
export const chunkPdf = (
  pages: PdfPage[],
  sourcePdf: string,
  options: ChunkOptions = {},
): Chunk[] => {
  const fits = makeFits(options);

  // Page boundaries are treated as paragraph breaks.
  const allLines: Line[] = [];
  for (const page of pages) {
    allLines.push({ text: "", pageNumber: page.pageNumber });
    for (const text of page.text.split("\n")) {
      allLines.push({ text, pageNumber: page.pageNumber });
    }
  }

  const chunks: Chunk[] = [];
  let currentSectionTitle = "Preamble";
  let currentSectionLines: Line[] = [];

  const flushSection = () => {
    chunks.push(
      ...splitSectionIntoChunks(
        currentSectionLines,
        currentSectionTitle,
        sourcePdf,
        fits,
      ),
    );
  };

  for (const line of allLines) {
    if (isSectionHeading(line.text)) {
      flushSection();
      currentSectionTitle = line.text.trim();
      currentSectionLines = [];
    } else {
      currentSectionLines.push(line);
    }
  }
  flushSection();

  return chunks;
};

/**
 * formatCitation
 *
 * Produces the human-readable citation string the agent includes in output.
 * Example: "BCBS_Preventive_Care_Policy.pdf | Section: 4.2 Modifier Requirements | Page: 12"
 */
export const formatCitation = (chunk: Chunk): string => {
  const { sourcePdf, sectionTitle, pageNumber } = chunk.metadata;
  return `${sourcePdf} | Section: ${sectionTitle} | Page: ${pageNumber}`;
};
