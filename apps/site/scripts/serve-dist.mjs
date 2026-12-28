import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const dist = fileURLToPath(new URL("../dist", import.meta.url));
const types = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css",
  ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json", ".webp": "image/webp",
  ".webm": "video/webm", ".mp4": "video/mp4", ".woff2": "font/woff2",
};

export async function serveDist({ port = 0, base = process.env.SITE_BASE ?? "/", directory = dist, published, origin, hold } = {}) {
  const prefix = base.endsWith("/") ? base : base + "/";
  const cache = new Map();
  const server = createServer(async (request, response) => {
    try {
      const pathname = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
      const isPublished = published && pathname.startsWith("/published/");
      if (isPublished && request.method !== "GET" && request.method !== "HEAD") {
        response.writeHead(405, { Allow: "GET, HEAD" }).end();
        return;
      }
      if (!isPublished && !pathname.startsWith(prefix)) throw new Error("outside site base");
      // Like the data host: the files of a publication stay the same. The minute in which a pointer is fresh is over.
      if (isPublished && hold) {
        await hold(pathname);
        response.setHeader("Cache-Control", pathname.endsWith("/latest.json") ? "public, no-cache" : "public, max-age=31536000, immutable");
      }
      const root = isPublished ? published() : directory;
      const relative = pathname.slice(isPublished ? "/published/".length : prefix.length) +
        (pathname.endsWith("/") ? "index.html" : "");
      const file = resolve(root, relative);
      if (!file.startsWith(root + sep)) throw new Error("outside site directory");
      if (!cache.has(file) || hold && pathname.endsWith("/latest.json")) {
        const body = await readFile(file);
        const compressible = /\.(html|js|css|svg|json|geojson|csv|fgb)$/.test(file);
        cache.set(file, { body, gzip: compressible ? gzipSync(body) : null });
      }
      const { body, gzip } = cache.get(file);
      const encoded = gzip && request.headers["accept-encoding"]?.includes("gzip") &&
        !(request.method === "HEAD" && file.endsWith(".fgb"));
      response.setHeader("Content-Type", types[extname(file)] ?? "application/octet-stream");
      if (isPublished) {
        if (!origin || request.headers.origin === origin) response.setHeader("Access-Control-Allow-Origin", origin ?? "*");
        response.setHeader("Access-Control-Expose-Headers", "Content-Range");
        response.setHeader("Timing-Allow-Origin", "*");
      }
      if (isPublished && /\.(fgb|pmtiles)$/.test(file)) {
        response.setHeader("Accept-Ranges", "bytes");
        const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? "");
        if (range) {
          const start = Number(range[1]);
          const end = range[2] ? Math.min(body.length - 1, Number(range[2])) : body.length - 1;
          if (start > end) {
            response.statusCode = 416;
            response.setHeader("Content-Range", `bytes */${body.length}`);
            response.end();
            return;
          }
          response.statusCode = 206;
          response.setHeader("Content-Range", `bytes ${start}-${end}/${body.length}`);
          response.setHeader("Content-Length", end - start + 1);
          response.end(body.subarray(start, end + 1));
          return;
        }
      }
      if (encoded) response.setHeader("Content-Encoding", "gzip");
      const payload = encoded ? gzip : body;
      response.setHeader("Content-Length", payload.length);
      response.end(payload);
    } catch (error) {
      response.statusCode = error.status ?? 404;
      response.end("Not found");
    }
  });
  await new Promise(resolve => server.listen(port, "127.0.0.1", resolve));
  const address = server.address();
  return { server, url: `http://127.0.0.1:${address.port}${prefix}` };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { url } = await serveDist({ port: Number(process.argv[2] ?? 4382) });
  console.log(url);
}
