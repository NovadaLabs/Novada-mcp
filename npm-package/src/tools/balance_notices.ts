// Balance readers and formatters shared by every tool that shows a balance.

/** MB as shown in every balance table: GB from 1024 MB up. */
export function mbToHuman(mb: number): string {
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb.toFixed(1)} MB`;
}

/**
 * The Capture (scraping credits) balance, from either shape: the live API returns a bare number;
 * `{ balance: <number> }` is accepted too. Undefined = not a readable balance.
 */
export function parseCaptureBalance(raw: unknown): number | undefined {
  const value = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>).balance : raw;
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
