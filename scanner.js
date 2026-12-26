import * as cheerio from "cheerio";
import { rootDomain, isThirdParty, matchesTracker } from "./domains.js";
import { classifyFields } from "./fields.js";
export { rootDomain } from "./domains.js";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));

export const trackerDb = JSON.parse(
  await readFile(join(__dirname, "data", "trackers.json"), "utf8")
).trackers;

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

/** Classify observed resource URLs against hostname-bound tracker rules. */
export function classifyTrackers(resourceUrls, pageHost) {
  const thirdParty = new Set();
  const identified = new Map();
  const rules = [...trackerDb].sort((a, b) => b.match.length - a.match.length);
  for (const href of resourceUrls) {
    let url;
    try { url = new URL(href); } catch { continue; }
    if (!["http:", "https:"].includes(url.protocol)) continue;
    if (!isThirdParty(url.hostname, pageHost)) continue;
    const hit = rules.find((t) => matchesTracker(url, t.match));
    if (hit) {
      const key = hit.owner + "|" + hit.category + "|" + hit.collects;
      if (!identified.has(key)) identified.set(key, { ...hit, sample: url.hostname });
    } else {
      thirdParty.add(url.hostname);
    }
  }
  return { knownTrackers: [...identified.values()], otherThirdParty: [...thirdParty] };
}

export function responseState(status, title = "", timedOut = false) {
  if ([401, 403, 407, 429, 451].includes(status) ||
      /^(access denied|just a moment|attention required|verify (that )?you are human|security check|request blocked)([ .!|–—-]|$)/i.test(title.trim())) return "blocked";
  if (!status || status < 200 || status >= 400) return "failed";
  return timedOut ? "partial" : "complete";
}

/** Parse Set-Cookie response headers. */
function parseCookies(headers) {
  const cookies = [];
  // Node fetch merges multiple Set-Cookie via getSetCookie() when available.
  const raw = typeof headers.getSetCookie === "function"
    ? headers.getSetCookie()
    : (headers.get("set-cookie") ? [headers.get("set-cookie")] : []);
  for (const line of raw) {
    const [pair] = line.split(";");
    const name = (pair.split("=")[0] || "").trim();
    if (name) {
      const persistent = /max-age|expires/i.test(line);
      cookies.push({ name, persistent });
    }
  }
  return cookies;
}

/** Compute a rough privacy score (higher = better). */
export function scoreResult(r) {
  if (r.scanStatus !== "complete" || r.mode !== "deep") return null;
  let score = 100;
  score -= r.knownTrackers.filter((t) => t.category === "advertising").length * 10;
  score -= r.knownTrackers.filter((t) => t.category === "session-replay").length * 12;
  score -= r.knownTrackers.filter((t) => ["analytics", "marketing", "ab-testing"].includes(t.category)).length * 5;
  // Unclassified hosts, ordinary API calls, forms and storage do not establish
  // tracking. Keep them in the report without penalizing the score.
  return Math.max(3, Math.min(100, Math.round(score)));
}

export async function scanUrl(input) {
  const url = normalizeUrl(input);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(url.href, {
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; PrivacyLens/1.0; +https://github.com/)",
        "Accept": "text/html,application/xhtml+xml",
      },
    });
  } catch (err) {
    clearTimeout(timer);
    const reason = err.name === "AbortError" ? "The site took too long to respond." : err.message;
    throw new Error(`Could not fetch ${url.hostname}: ${reason}`);
  }
  clearTimeout(timer);

  const cookies = parseCookies(res.headers);
  const server = res.headers.get("server") || null;

  // Read body with a size cap.
  const reader = res.body?.getReader?.();
  let html = "";
  if (reader) {
    const decoder = new TextDecoder();
    let bytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      html += decoder.decode(value, { stream: true });
      if (bytes > MAX_BYTES) { try { await reader.cancel(); } catch {} break; }
    }
  } else {
    html = await res.text();
  }

  const $ = cheerio.load(html);
  const resourceUrls = extractResourceHosts($, url.href);
  const { knownTrackers, otherThirdParty } = classifyTrackers(resourceUrls, url.hostname);
  const dataFromYou = extractDataFromYou($);

  // Inline pixel/beacon signatures the DOM parse can miss.
  const lowerHtml = html.toLowerCase();
  const inlineSignals = [];
  if (/gtag\(|googletagmanager/.test(lowerHtml)) inlineSignals.push("Google Analytics / GA4 (inline)");
  if (/fbq\(|facebook pixel/.test(lowerHtml)) inlineSignals.push("Meta Pixel (inline)");
  if (/ttq\.|tiktok pixel/.test(lowerHtml)) inlineSignals.push("TikTok Pixel (inline)");

  const result = {
    url: url.href,
    domain: url.hostname,
    scannedAt: new Date().toISOString(),
    server,
    status: res.status,
    mode: "fast",
    scanStatus: responseState(res.status, $("title").text()) === "complete" ? "partial" : responseState(res.status, $("title").text()),
    knownTrackers,
    otherThirdParty,
    cookies,
    dataFromYou,
    inlineSignals,
    resourceCount: resourceUrls.length,
  };
  result.privacyScore = scoreResult(result);
  return result;
}
