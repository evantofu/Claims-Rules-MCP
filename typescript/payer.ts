/**
 * payer.ts
 *
 * Normalizes payer names so the name given at ingest time ("--payer BCBS")
 * and the name given at query time ("bcbs", "BCBS ") resolve to the same key.
 */
export const normalizePayer = (payer: string): string =>
  payer
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
