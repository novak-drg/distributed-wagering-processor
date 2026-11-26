const BASE_DELAY_MS = 1_000;
const MAX_DELAY_MS = 300_000;

/**
 * Deterministic retry delay for the given attempt (1-based): 1 s, 2 s, 4 s, ... capped at 5 min.
 * No jitter, so callers and tests get the same schedule every time.
 */
export function exponentialBackoffMs(attempt: number): number {
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new RangeError('attempt must be an integer >= 1');
  }
  // For very large attempts 2 ** n overflows to Infinity, which Math.min still caps.
  return Math.min(BASE_DELAY_MS * 2 ** (attempt - 1), MAX_DELAY_MS);
}
