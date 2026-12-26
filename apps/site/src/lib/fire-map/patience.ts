/** One try may take this long. A slow data host needs up to about 20 seconds for a file that Cloudflare does not hold yet. */
export const tryLimit = 25_000;
/** All tries for one file together. */
export const totalLimit = 45_000;
/** The pauses before the next try. */
export const waits = [1_000, 2_000, 4_000];
/** The data host refuses an address that asks too often, for about ten seconds. */
const refusedWait = 11_000;

interface Answer { body: ArrayBuffer; status: number; statusText: string; headers: Headers }

export const pause = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });
const passes = (status: number) => status === 408 || status === 429 || status >= 500;

function stopAfter(ms: number) {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(new DOMException("The data host did not answer in time", "TimeoutError")), ms);
  return { signal: stop.signal, clear: () => clearTimeout(timer) };
}

/** The head of a page asks for the pointer before the scripts have loaded. */
function takeEarlyPointer(href: string) {
  const host = globalThis as typeof globalThis & { fimraEarlyPointer?: { url: string; response: Promise<Response> } };
  const early = host.fimraEarlyPointer;
  if (early?.url !== href) return undefined;
  delete host.fimraEarlyPointer;
  return early.response;
}

async function answer(href: string, options: RequestInit): Promise<Answer> {
  let early = (options.cache ?? "default") === "default" ? takeEarlyPointer(href) : undefined;
  const all = stopAfter(totalLimit);
  try {
    for (let turn = 0; ; turn++) {
      let found: Answer | undefined, problem: unknown;
      const one = stopAfter(tryLimit);
      try {
        const response = await (early ?? fetch(href, { ...options, signal: AbortSignal.any([one.signal, all.signal]) }));
        const { status, statusText, headers } = response;
        found = { status, statusText, headers, body: await response.arrayBuffer() };
      } catch (error) {
        problem = error;
      } finally {
        one.clear();
        early = undefined;
      }
      if (found && !passes(found.status)) return found;
      if (turn < waits.length && !all.signal.aborted) {
        await pause(found?.status === 429 ? refusedWait : waits[turn]);
        if (!all.signal.aborted) continue;
      }
      if (found) return found;
      throw problem;
    }
  } finally {
    all.clear();
  }
}

const asked = new Map<string, Promise<Answer>>();

/**
 * Fetch a file, and ask again when it does not come. Only one request for a file is ever on its way:
 * a second reader gets the answer to the first one, because more copies would only slow the data host.
 */
export async function patientFetch(href: string, options: RequestInit = {}) {
  const key = `${href} ${new Headers(options.headers).get("range") ?? ""}`;
  let task = asked.get(key);
  if (!task) {
    task = answer(href, options).finally(() => asked.delete(key));
    asked.set(key, task);
  }
  const { body, status, statusText, headers } = await task;
  return new Response(status === 204 || status === 304 ? null : body, { status, statusText, headers });
}
