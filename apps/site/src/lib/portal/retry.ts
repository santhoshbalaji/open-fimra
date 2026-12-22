/** Run a request, waiting for each delay (ms) before another attempt. Throws the last error. */
export async function withRetries<T>(attempt: () => Promise<T>, delays: readonly number[]): Promise<T> {
  for (const delay of delays) {
    try {
      return await attempt();
    } catch {
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
  return attempt();
}
