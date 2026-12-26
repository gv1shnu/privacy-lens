import * as cheerio from "cheerio";
import { classifyFields } from "./fields.js";
import { observeNetwork } from "./collectors/network.js";
import { responseState, blockedCode } from "./status.js";
import { safeFetch } from "./security/netguard.js";
import { SCANNER_VERSION, SCORE_VERSION } from "./version.js";
export { rootDomain } from "./domains.js";
export { trackerDb } from "./collectors/network.js";
export { responseState } from "./status.js";

const FETCH_TIMEOUT_MS = 12000;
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

/** Pull every external resource URL referenced in the HTML. */
function extractResourceHosts($, pageUrl) {
  const urls = new Set();
  const add = (val) => {
    if (!val) return;
    try {
      const u = new URL(val, pageUrl);
      if (u.protocol !== "http:" && u.protocol !== "https:") return; // skip data:, blob:, mailto:, etc.
      if (!u.hostname) return;
      urls.add(u.href);
    } catch { /* ignore malformed */ }
  };
  $("script[src]").each((_, el) => add($(el).attr("src")));
  $("img[src]").each((_, el) => add($(el).attr("src")));
  $("iframe[src]").each((_, el) => add($(el).attr("src")));
  $('link[rel="stylesheet"][href], link[rel="preload"][href], link[rel="modulepreload"][href], link[rel="preconnect"][href]').each((_, el) => add($(el).attr("href")));
  $("source[src]").each((_, el) => add($(el).attr("src")));
  return [...urls];
}

/** Detect forms and the kinds of personal data they ask FROM the user. */
function extractDataFromYou($) {
  // Static HTML cannot establish computed visibility. Exclude obvious hidden fields.
  const fields = [];
  $("input, textarea, select").each((_, el) => {
    const node = $(el);
    if (node.is("[hidden], [disabled], [inert]") || node.parents("[hidden], [inert]").length ||
        /display\s*:\s*none|visibility\s*:\s*hidden/i.test(node.attr("style") || "")) return;
    fields.push({
      type: node.attr("type"), name: node.attr("name"), id: node.attr("id"),
      autocomplete: node.attr("autocomplete"), placeholder: node.attr("placeholder"),
      label: node.attr("id") ? $("label").filter((_, l) => $(l).attr("for") === node.attr("id")).text() : node.closest("label").text(),
    });
  });
  return classifyFields(fields);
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
 * as SCORE_VERSION and explained in the README. Only complete browser visits get one.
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
  const $ = cheerio.load(html);
  const state = responseState(res.status, $("title").first().text(), false, res.headers);
  // Static HTML never shows everything, so its best possible outcome is partial.
  const scanStatus = state === "complete" ? "partial" : state;
  const usable = scanStatus === "partial";

  const resourceUrls = usable ? extractResourceHosts($, finalUrl.href) : null;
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
    dataFromYou: usable ? extractDataFromYou($) : null,
    fingerprinting: null,
    inlineSignals,
    resourceCount: resourceUrls?.length ?? null,
    scannerVersion: SCANNER_VERSION, scoreVersion: SCORE_VERSION, privacyScore: null,
  };
}
