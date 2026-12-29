import { Worker } from "node:worker_threads";
import { observeNetwork } from "./collectors/network.js";
import { responseState, blockedCode } from "./status.js";
import { safeFetch } from "./security/netguard.js";
import { SCANNER_VERSION, SCORE_VERSION } from "./version.js";
export { rootDomain } from "./domains.js";
export { trackerDb } from "./collectors/network.js";
export { responseState } from "./status.js";

const FETCH_TIMEOUT_MS = 12000;
const PARSE_TIMEOUT_MS = 8000;
const MAX_BYTES = 4 * 1024 * 1024; // 4MB cap

/** Normalize user input into a proper URL. */
export function normalizeUrl(input) {
  let raw = String(input || "").trim();
  if (!raw) throw new Error("No URL provided");
  if (!/^https?:\/\//i.test(raw)) raw = "https://" + raw;
  const u = new URL(raw); // throws if invalid
  if (!/^https?:$/.test(u.protocol)) throw new Error("Only http/https URLs are supported");
  return u;
}

/** Read the HTML in a separate thread, so a page built to be slow cannot freeze the server. */
function readPage(html, pageUrl, timeoutMs) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./static-page.js", import.meta.url), { workerData: { html, pageUrl }, env: {} });
    const fail = () => reject(Object.assign(new Error("The page is too complex to read."), { code: "page_too_complex" }));
    const timer = setTimeout(() => { fail(); worker.terminate(); }, timeoutMs);
    worker.once("message", resolve);
    worker.once("error", fail);
    worker.once("exit", () => { clearTimeout(timer); fail(); });
  });
}

/** Classify observed resource URLs, grouped the way the web interface shows them. */
export function classifyTrackers(resourceUrls, pageHost) {
  const { observations, otherThirdPartyHosts } = observeNetwork(resourceUrls, pageHost);
  const grouped = new Map();
  for (const o of observations) {
    const key = `${o.provider}|${o.category}|${o.typicalPurpose}`;
    if (!grouped.has(key)) grouped.set(key, { match: o.matchedRule, owner: o.provider, category: o.category, collects: o.typicalPurpose, sample: o.observedHost });
  }
  return { knownTrackers: [...grouped.values()], otherThirdParty: otherThirdPartyHosts };
}

/** Cookie names and lifetimes from Set-Cookie headers. Values are dropped. */
function parseCookies(headers) {
  return [headers["set-cookie"] || []].flat().map((line) => ({
    name: (line.split(";")[0].split("=")[0] || "").trim(),
    persistent: /;\s*(max-age|expires)\s*=/i.test(line),
  })).filter((c) => c.name);
}

/**
 * A rough heuristic (higher = fewer matched tracking providers). It is versioned
 * as SCORE_VERSION and explained in docs/dataset-methodology.md. Only complete browser visits get one.
 */
export function scoreResult(r) {
  if (r.scanStatus !== "complete" || r.mode !== "deep") return null;
  let score = 100;
  score -= r.knownTrackers.filter((t) => t.category === "advertising").length * 10;
  score -= r.knownTrackers.filter((t) => t.category === "session-replay").length * 12;
  score -= r.knownTrackers.filter((t) => ["analytics", "marketing", "ab-testing"].includes(t.category)).length * 5;
  // Unclassified hosts, ordinary API calls, forms and storage do not establish
  // tracking. Keep them in the report without penalizing the score.
  return Math.max(0, Math.min(100, Math.round(score)));
}

export async function scanUrl(input, guardOptions = {}) {
  const url = normalizeUrl(input);
  let res;
  try {
    res = await safeFetch(url.href, {
      ...guardOptions, timeoutMs: FETCH_TIMEOUT_MS, maxBytes: MAX_BYTES,
      headers: { "user-agent": `Mozilla/5.0 (compatible; PrivacyLens/${SCANNER_VERSION})`, accept: "text/html,application/xhtml+xml" },
    });
  } catch (err) {
    throw Object.assign(new Error(`Could not fetch ${url.hostname}: ${err.message}`), { code: err.code });
  }
  const finalUrl = new URL(res.url);
  const html = res.body.toString("utf8");
  const page = await readPage(html, finalUrl.href, guardOptions.parseTimeoutMs ?? PARSE_TIMEOUT_MS);
  const state = responseState(res.status, page.title, false, res.headers);
  // Static HTML never shows everything, so its best possible outcome is partial.
  const scanStatus = state === "complete" ? "partial" : state;
  const usable = scanStatus === "partial";

  const resourceUrls = usable ? page.resourceUrls : null;
  const { knownTrackers, otherThirdParty } = usable
    ? classifyTrackers(resourceUrls, finalUrl.hostname) : { knownTrackers: null, otherThirdParty: null };

  // Snippets in the HTML suggest a tag is present. They do not show that it ran.
  const inlineSignals = [];
  if (usable) {
    if (/\bgtag\(|googletagmanager\.com/i.test(html)) inlineSignals.push("Google tag snippet in HTML");
    if (/\bfbq\(/i.test(html)) inlineSignals.push("Meta Pixel snippet in HTML");
    if (/\bttq\.(load|page|track)\b/i.test(html)) inlineSignals.push("TikTok Pixel snippet in HTML");
  }
  return {
    mode: "fast", engine: "static", browser: null,
    url: finalUrl.href, requestedUrl: url.href, domain: finalUrl.hostname,
    scannedAt: new Date().toISOString(),
    server: res.headers.server || null,
    status: res.status, scanStatus,
    errorCode: state === "blocked" ? blockedCode(res.status, res.headers) : state === "failed" ? "http_error" : "static_scan",
    limitations: "A static scan reads the first HTML only. It cannot see script activity, rendered forms or whether a field is visible.",
    knownTrackers, otherThirdParty,
    cookies: usable ? parseCookies(res.headers) : null,
    dataFromYou: usable ? page.dataFromYou : null,
    fingerprinting: null,
    inlineSignals,
    resourceCount: resourceUrls?.length ?? null,
    scannerVersion: SCANNER_VERSION, scoreVersion: SCORE_VERSION, privacyScore: null,
  };
}
