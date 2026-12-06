/**
 * embedding.ts
 *
 * Shared embedding model used by ingest.ts (write time) and
 * PayerRequirementsTool.ts (query time). Both sides must use the same model,
 * so it is defined once here.
 */

export const EMBEDDING_MODEL = "Xenova/all-MiniLM-L6-v2";

/**
 * all-MiniLM-L6-v2 is configured for 256 word pieces (sentence-transformers
 * max_seq_length), including the [CLS] and [SEP] tokens. Anything longer is
 * truncated before embedding, so the rest of the text never reaches the vector.
 */
export const EMBEDDING_MAX_TOKENS = 256;

type Embedder = (
  text: string,
  options: { pooling: "mean"; normalize: boolean },
) => Promise<{ data: ArrayLike<number> }>;

type Tokenizer = { encode: (text: string) => number[] };

let embedder: Embedder | null = null;
let tokenizer: Tokenizer | null = null;

export const getEmbedding = async (text: string): Promise<number[]> => {
  if (!embedder) {
    const { pipeline } = await import("@xenova/transformers");
    embedder = (await pipeline(
      "feature-extraction",
      EMBEDDING_MODEL,
    )) as unknown as Embedder;
  }

  const output = await embedder(text, { pooling: "mean", normalize: true });
  return Array.from(output.data);
};

/**
 * Returns a function that counts tokens exactly as the embedding model sees
 * them, special tokens included.
 */
export const getTokenCounter = async (): Promise<(text: string) => number> => {
  if (!tokenizer) {
    const { AutoTokenizer } = await import("@xenova/transformers");
    tokenizer = (await AutoTokenizer.from_pretrained(
      EMBEDDING_MODEL,
    )) as unknown as Tokenizer;
  }

  const loaded = tokenizer;
  return (text: string) => loaded.encode(text).length;
};
