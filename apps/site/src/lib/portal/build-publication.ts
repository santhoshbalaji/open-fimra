import { publication } from "../fire-map/config";
import { pause } from "../fire-map/patience";
import { openPublication, type PublishedVersion } from "../fire-map/publication";
import { withRetries } from "./retry";

declare const process: { env: { SITE_BUILD_DATA_URL?: string; SITE_REQUIRE_PUBLICATION?: string } };

let pinned: Promise<PublishedVersion> | undefined;
const files = new Map<string, Promise<{ body: ArrayBuffer; status: number; headers: Headers }>>();
const waiting: (() => void)[] = [];
let active = 0;
// GitHub builds far from the data host, where one file can take over a second.
const maxRequests = 40;
// The data host refuses more than 1,000 requests in 10 seconds from one address.
const gap = 15;
let nextStart = 0;

// The limiter covers the file index reads as well as the requests that use them.
async function limited<T>(read: () => Promise<T>) {
  if (active === maxRequests) await new Promise<void>(ready => waiting.push(ready));
  else active++;
  try {
    const wait = nextStart - Date.now();
    nextStart = Math.max(nextStart, Date.now()) + gap;
    if (wait > 0) await pause(wait);
    return await read();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
}

async function request(url: string, init?: RequestInit) {
  if (!files.has(url)) files.set(url, limited(() => withRetries(async () => {
    const response = await fetch(url, {
      ...init, headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(20_000),
    }).catch(cause => { throw new Error(`Could not fetch ${url}`, { cause }); });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 429) await pause(11_000);
      throw new Error(`HTTP ${response.status} from ${url}`);
    }
    return { body: await response.arrayBuffer(), status: response.status, headers: response.headers };
  }, [1_000, 3_000])));
  const { body, status, headers } = await files.get(url)!;
  return new Response(body, { status, headers });
}

/** The immutable publication used by all data-backed HTML in this build. */
export function buildPublication(site?: URL) {
  const endpoint = process.env.SITE_BUILD_DATA_URL || publication;
  if (!endpoint || (!site && !URL.canParse(endpoint))) {
    if (process.env.SITE_REQUIRE_PUBLICATION === "1") throw new Error("Set the public data URL before building the site");
    return undefined;
  }
  return pinned ??= (async () => {
    const publisher = openPublication(endpoint, site?.href ?? endpoint, request);
    return publisher.version(await publisher.latest());
  })();
}
