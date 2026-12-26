// Network protection for visits to untrusted websites.
//
// Every browser runs behind startGuard(), a forwarding proxy on loopback. The
// proxy resolves each hostname itself, refuses non-public addresses, and dials
// the exact address it checked. This covers the first URL, redirects, every
// subresource and WebSockets, and leaves no gap for DNS rebinding.
import http from "node:http";
import https from "node:https";
import net from "node:net";
import zlib from "node:zlib";
import { lookup as dnsLookup } from "node:dns/promises";
import ipaddr from "ipaddr.js";

export const GUARD_HEADER = "x-privacy-lens-guard";
const DEFAULT_PORTS = [80, 443];

export class GuardError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "GuardError";
    this.code = code;
  }
}

const bare = (host) => String(host || "").replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();

/** True only for globally routable unicast addresses. */
export function isPublicAddress(address) {
  let ip;
  try { ip = ipaddr.parse(bare(address)); } catch { return false; }
  if (ip.kind() === "ipv6" && ip.isIPv4MappedAddress()) ip = ip.toIPv4Address();
  if (ip.range() !== "unicast") return false;
  // Only 2000::/3 is allocated as global unicast.
  return ip.kind() === "ipv4" || (ip.parts[0] & 0xe000) === 0x2000;
}

/** Resolve a host and refuse it if any of its addresses is not public. */
export async function resolvePublic(hostname, options = {}) {
  const lookup = options.lookup || ((h) => dnsLookup(h, { all: true }));
  const isAllowed = options.isAllowed || isPublicAddress;
  const host = bare(hostname);
  if (net.isIP(host)) {
    if (!isAllowed(host)) throw new GuardError("prohibited_address", "Refusing to contact a non-public address.");
    return host;
  }
  if (/(^|\.)(localhost|local|internal|onion)$/.test(host)) {
    throw new GuardError("prohibited_address", "Refusing to contact a local or internal host.");
  }
  let records;
  try { records = await lookup(host); } catch { records = []; }
  if (!records.length) throw new GuardError("dns_error", "Host did not resolve.");
  if (records.some((r) => !isAllowed(r.address))) {
    throw new GuardError("prohibited_address", "Host resolves to a non-public address.");
  }
  return records[0].address;
}

/** Reject URLs the scanner must never open. Returns a normalized URL. */
export function assertScannableUrl(value, ports = DEFAULT_PORTS) {
  const url = value instanceof URL ? value : new URL(value);
  if (!["http:", "https:"].includes(url.protocol)) throw new GuardError("unsupported_url", "Only http/https URLs are supported");
  if (url.username || url.password) throw new GuardError("unsupported_url", "URLs containing credentials are not supported");
  const port = Number(url.port) || (url.protocol === "https:" ? 443 : 80);
  if (!ports.includes(port)) throw new GuardError("prohibited_port", "Port is not allowed.");
  return url;
}

export async function startGuard(options = {}) {
  const { ports = DEFAULT_PORTS, maxBytes = 100 * 1024 * 1024, maxConnections = 300, connectTimeoutMs = 15000 } = options;
  // `dial` lets tests send an approved address to a local fixture server.
  const dial = options.dial || ((ip, port) => ({ host: ip, port }));
  const events = new Map(); // hostname -> { code, count }
  const reached = new Set(); // hostnames that really accepted a connection
  const sockets = new Set();
  let bytes = 0;
  let limitExceeded = false;

  const note = (host, code) => {
    const e = events.get(host) || { code, count: 0 };
    events.set(host, { code, count: e.count + 1 });
  };
  const count = (chunk) => {
    bytes += chunk.length;
    if (bytes > maxBytes && !limitExceeded) {
      limitExceeded = true;
      for (const s of sockets) s.destroy();
    }
  };
  const approve = async (host, port) => {
    if (limitExceeded) throw new GuardError("byte_limit", "Transfer limit reached.");
    if (sockets.size >= maxConnections) throw new GuardError("connection_limit", "Connection limit reached.");
    if (!ports.includes(port)) throw new GuardError("prohibited_port", "Port is not allowed.");
    return dial(await resolvePublic(host, options), port, host);
  };
  const track = (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    return socket;
  };

  const server = http.createServer(async (req, res) => {
    const refuse = (code) => {
      if (res.headersSent) return res.destroy();
      res.writeHead(403, { [GUARD_HEADER]: code, "content-type": "text/plain", connection: "close" });
      res.end("Request refused by the scanner's network guard.");
    };
    let url;
    try { url = new URL(req.url); } catch { return refuse("unsupported_url"); }
    if (url.protocol !== "http:") return refuse("unsupported_url");
    try {
      const target = await approve(url.hostname, Number(url.port) || 80);
      const headers = { ...req.headers, host: url.host };
      delete headers["proxy-connection"];
      delete headers["proxy-authorization"];
      const upstream = http.request({
        ...target, method: req.method, path: url.pathname + url.search, headers, agent: false, timeout: connectTimeoutMs,
      }, (up) => {
        reached.add(bare(url.hostname));
        up.on("data", count);
        // Never let a site forge the guard's own marker.
        const out = { ...up.headers };
        delete out[GUARD_HEADER];
        res.writeHead(up.statusCode, out);
        up.pipe(res);
      });
      upstream.on("socket", track);
      upstream.on("timeout", () => upstream.destroy(new Error("timeout")));
      upstream.on("error", () => { note(url.hostname, "connection_error"); refuse("connection_error"); });
      res.on("close", () => upstream.destroy());
      req.pipe(upstream);
    } catch (err) {
      note(url.hostname, err.code || "connection_error");
      refuse(err.code || "connection_error");
    }
  });

  server.on("connect", async (req, client, head) => {
    client.on("error", () => {});
    const m = /^(.*):(\d+)$/.exec(req.url || "");
    const host = bare(m?.[1]);
    const refuse = (code) => {
      note(host, code);
      if (client.writable) client.end(`HTTP/1.1 403 Forbidden\r\n${GUARD_HEADER}: ${code}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    };
    if (!m) return refuse("unsupported_url");
    try {
      const target = await approve(host, Number(m[2]));
      const upstream = track(net.connect(target));
      let connected = false;
      upstream.setTimeout(connectTimeoutMs, () => { if (!connected) upstream.destroy(new Error("timeout")); });
      upstream.on("connect", () => {
        connected = true;
        reached.add(host);
        upstream.setTimeout(0);
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        upstream.on("data", count);
        client.pipe(upstream).pipe(client);
      });
      upstream.on("error", () => { if (connected) client.destroy(); else refuse("connection_error"); });
      upstream.on("close", () => client.destroy());
      client.on("close", () => upstream.destroy());
    } catch (err) {
      refuse(err.code || "connection_error");
    }
  });
  server.on("clientError", (_err, socket) => socket.destroy());

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    /** Why the guard refused or could not reach a host, or null. */
    codeFor: (host) => events.get(bare(host))?.code || null,
    /**
     * Browsers differ in how they report a refusal, and some present it as a
     * response. Only a host the guard connected to can have answered.
     */
    reached: (host) => reached.has(bare(host)),
    refusals: () => [...events].map(([host, e]) => ({ host, ...e })),
    get limitExceeded() { return limitExceeded; },
    async close() {
      for (const s of sockets) s.destroy();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** GET a URL without a browser, applying the same address rules to every hop. */
export async function safeFetch(input, options = {}) {
  const { headers = {}, timeoutMs = 12000, maxBytes = 4 * 1024 * 1024, maxRedirects = 5, ports } = options;
  const dial = options.dial || ((ip, port) => ({ host: ip, port }));
  const deadline = Date.now() + timeoutMs;
  let url = assertScannableUrl(input, ports);
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const ip = await resolvePublic(url.hostname, options);
    const secure = url.protocol === "https:";
    const res = await new Promise((resolve, reject) => {
      const req = (secure ? https : http).request({
        ...dial(ip, Number(url.port) || (secure ? 443 : 80), url.hostname),
        path: url.pathname + url.search,
        servername: secure && !net.isIP(bare(url.hostname)) ? url.hostname : undefined,
        headers: { "accept-encoding": "gzip, br", ...headers, host: url.host },
        agent: false,
        rejectUnauthorized: options.rejectUnauthorized,
        signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
      }, resolve);
      req.on("error", (err) => reject(new GuardError(
        ["AbortError", "TimeoutError"].includes(err.name) ? "navigation_timeout" : "connection_error",
        err.name === "AbortError" ? "The site took too long to respond." : `Request failed (${err.code || "network error"}).`)));
      req.end();
    });
    if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
      res.destroy();
      url = assertScannableUrl(new URL(res.headers.location, url), ports);
      continue;
    }
    const encoding = res.headers["content-encoding"];
    const stream = encoding === "gzip" ? res.pipe(zlib.createGunzip()) : encoding === "br" ? res.pipe(zlib.createBrotliDecompress()) : res;
    const chunks = [];
    let size = 0;
    let truncated = false;
    try {
      for await (const chunk of stream) {
        chunks.push(chunk);
        size += chunk.length;
        if (size > maxBytes) { truncated = true; break; }
      }
    } catch { truncated = true; }
    res.destroy();
    return { url: url.href, status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), truncated };
  }
  throw new GuardError("too_many_redirects", "Too many redirects.");
}
