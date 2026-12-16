/** Blank, non-numeric, zero or negative env values fall back to the default. */
export function parsePositiveIntEnv(
  raw: string | number | undefined,
  fallback: number,
): number {
  // Whole-string check: parseInt would read "5m" as 5 ms.
  const value = String(raw ?? '').trim();
  const parsed = /^\d+$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}
