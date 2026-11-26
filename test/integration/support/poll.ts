/** Retries `attempt` until it returns a value (not undefined) or the deadline passes. */
export async function pollUntil<T>(
  description: string,
  attempt: () => Promise<T | undefined>,
  { timeoutMs = 10_000, intervalMs = 100 } = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const result = await attempt();
    if (result !== undefined) {
      return result;
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${description}`);
    }
    await Bun.sleep(intervalMs);
  }
}
