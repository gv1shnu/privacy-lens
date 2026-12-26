// One visit to one website in one browser engine. All three engines share this
// code, so their results have the same shape. Unavailable data is always null.
import { getAdapter } from "./browsers/index.js";
import { startGuard, resolvePublic, assertScannableUrl, GUARD_HEADER } from "./security/netguard.js";
import { observeNetwork, RULE_VERSION } from "./collectors/network.js";
import { describeCookies } from "./collectors/cookies.js";
import { SIGNALS, installSignalHooks, collectSignals } from "./collectors/signals.js";
import { collectForms } from "./collectors/forms.js";
import { responseState, blockedCode, looksLikeChallenge } from "./status.js";
import { normalizeUrl, scoreResult } from "./scanner.js";
import { SCANNER_VERSION, SCORE_VERSION } from "./version.js";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const hostOf = (href) => { try { return new URL(href).hostname; } catch { return ""; } };

/** Bound any single step, so a hostile page cannot hold a visit open. */
function within(promise, ms, label) {
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

function failureCode(err, hostCode) {
  if (hostCode) return hostCode;
  if (err.name === "TimeoutError") return "navigation_timeout";
  if (/download is starting/i.test(err.message)) return "not_html";
  if (/CERT|SSL|TLS|certificate|SEC_ERROR/i.test(err.message)) return "tls_error";
  return "navigation_error";
}

export async function visitSite(input, options = {}) {
  const {
    browser = "chromium", navigationTimeoutMs = 30000, observationMs = 5000, totalTimeoutMs = 90000,
    guardOptions = {}, contextOptions = {}, maxBytes, adapter = getAdapter(browser),
  } = options;
  const url = assertScannableUrl(normalizeUrl(input), guardOptions.ports);
  const started = Date.now();
  const result = {
    scannerVersion: SCANNER_VERSION, ruleVersion: RULE_VERSION, scoreVersion: SCORE_VERSION,
    browser, browserVersion: null, cookiePolicy: null,
    requestedUrl: url.href, domain: url.hostname, finalUrl: null, finalDomain: null,
    scannedAt: new Date(started).toISOString(), scanStatus: "failed", errorCode: null, httpStatus: null,
    consentState: "not_interacted",
    network: null, cookies: null, signals: null, unsupportedSignals: null, forms: null, textLength: null,
    environment: null, collectionErrors: [], privacyScore: null, durationMs: null,
  };
  const finish = (scanStatus, errorCode = null) => {
    Object.assign(result, { scanStatus, errorCode, durationMs: Date.now() - started });
    return result;
  };

  if (!adapter.isInstalled(browser)) return finish("unsupported", "browser_unavailable");
  try { await resolvePublic(url.hostname, guardOptions); } catch (err) { return finish("failed", err.code || "dns_error"); }

  const guard = await startGuard({ ...guardOptions, ...(maxBytes ? { maxBytes } : {}) });
  let visit;
  let expired = false;
  const deadline = setTimeout(() => { expired = true; visit?.close().catch(() => {}); }, totalTimeoutMs);
  try {
    visit = await adapter.openVisit(browser, { proxy: guard.url, contextOptions, initScript: installSignalHooks });
    const { page, context } = visit;
    result.browserVersion = visit.browserVersion;
    result.cookiePolicy = visit.cookiePolicy;

    const responses = [];
    let requestCount = 0;
    let failedRequestCount = 0;
    let main = null; // latest main-frame document response
    let mainHost = url.hostname;
    const isMainNavigation = (req) => {
      try { return req.isNavigationRequest() && req.frame() === page.mainFrame(); } catch { return false; }
    };
    context.on("request", (req) => {
      requestCount++;
      if (isMainNavigation(req)) mainHost = new URL(req.url()).hostname;
    });
    context.on("requestfailed", () => failedRequestCount++);
    context.on("response", (res) => {
      // A refusal written by the guard is not a response from the site.
      const guarded = res.headers()[GUARD_HEADER];
      if (isMainNavigation(res.request())) main = { status: res.status(), headers: res.headers(), guarded };
      // WebKit announces a response with status 0 when the connection broke.
      if (!guarded && res.status() > 0) responses.push(res.url());
    });

    let timedOut = false;
    let navigationError = null;
    try {
      await page.goto(url.href, { waitUntil: "load", timeout: navigationTimeoutMs });
    } catch (err) {
      if (err.name === "TimeoutError") timedOut = true;
      else navigationError = err;
    }
    if (main && !main.guarded && !guard.reached(mainHost)) main.guarded = guard.codeFor(mainHost) || "connection_error";
    if (navigationError || main?.guarded || (timedOut && !main)) {
      const code = expired ? "navigation_timeout" : main?.guarded || failureCode(navigationError || { name: "TimeoutError", message: "" }, guard.codeFor(mainHost));
      return finish(code === "not_html" ? "unsupported" : "failed", code);
    }
    // The same observation window for every site keeps visits comparable.
    await wait(observationMs);

    // The page may have navigated again during the window.
    if (main?.guarded || !guard.reached(mainHost)) return finish("failed", main?.guarded || guard.codeFor(mainHost) || "navigation_error");
    const status = main?.status || 0;
    result.httpStatus = status || null;
    let finalUrl;
    try { finalUrl = new URL(page.url()); } catch { finalUrl = null; }
    if (!finalUrl || !/^https?:$/.test(finalUrl.protocol)) return finish("failed", guard.codeFor(mainHost) || "navigation_error");
    result.finalUrl = finalUrl.href;
    result.finalDomain = finalUrl.hostname;

    const title = await within(page.title(), 5000, "title").catch(() => "");
    const state = responseState(status, title, timedOut, main?.headers);
    if (state === "blocked") return finish("blocked", blockedCode(status, main?.headers));
    if (state === "failed") return finish("failed", "http_error");
    const contentType = main.headers["content-type"] || "";
    if (contentType && !/html/i.test(contentType)) return finish("unsupported", "not_html");

    const collect = async (name, fn) => {
      try { return await within(fn(), 20000, name); } catch { result.collectionErrors.push(name); return null; }
    };
    const signals = await collect("signals", () => collectSignals(page));
    result.signals = signals?.signals ?? null;
    result.unsupportedSignals = signals?.unsupported ?? null;
    result.environment = signals?.environment ?? null;
    if (signals?.unreadableFrames) result.collectionErrors.push("signals_in_some_frames");
    result.forms = await collect("forms", () => collectForms(page));
    result.cookies = await collect("cookies", async () => describeCookies(await visit.cookies(), finalUrl.hostname));
    result.network = { ...observeNetwork(responses.filter((u) => guard.reached(hostOf(u))), finalUrl.hostname), requestCount, failedRequestCount, guardRefusals: guard.refusals() };
    const text = await within(page.evaluate(() => (document.body?.innerText || "").trim()), 5000, "text").catch(() => null);
    result.textLength = text?.length ?? null;

    if (expired) throw new Error("visit expired");
    if (guard.limitExceeded) return finish("partial", "byte_limit");
    if (text !== null && looksLikeChallenge(text, page.frames().map((f) => f.url()))) return finish("partial", "challenge_suspected");
    if (state === "partial") return finish("partial", "navigation_timeout");
    if (result.collectionErrors.some((e) => e !== "signals_in_some_frames")) return finish("partial", "collection_incomplete");

    finish("complete");
    result.privacyScore = scoreResult(toWebResult(result));
    return result;
  } catch {
    // A visit that broke midway is reported without its half-read evidence.
    Object.assign(result, { network: null, cookies: null, signals: null, unsupportedSignals: null, forms: null, textLength: null, environment: null });
    return finish("failed", expired ? "navigation_timeout" : "browser_error");
  } finally {
    clearTimeout(deadline);
    await visit?.close().catch(() => {});
    await guard.close();
  }
}

/** The shape the web interface and the original /api/scan response use. */
export function toWebResult(r) {
  const seen = new Map();
  for (const o of r.network?.observations || []) {
    const key = `${o.provider}|${o.category}|${o.typicalPurpose}`;
    if (!seen.has(key)) seen.set(key, { match: o.matchedRule, owner: o.provider, category: o.category, collects: o.typicalPurpose, sample: o.observedHost });
  }
  return {
    mode: "deep", engine: "playwright", browser: r.browser, browserVersion: r.browserVersion,
    url: r.finalUrl || r.requestedUrl, requestedUrl: r.requestedUrl, domain: r.finalDomain || r.domain,
    scanStatus: r.scanStatus, errorCode: r.errorCode, timedOut: r.errorCode === "navigation_timeout",
    scannedAt: r.scannedAt, status: r.httpStatus,
    knownTrackers: r.network && [...seen.values()], otherThirdParty: r.network && r.network.otherThirdPartyHosts,
    cookies: r.cookies, dataFromYou: r.forms, signals: r.signals, unsupportedSignals: r.unsupportedSignals,
    fingerprinting: r.signals && [...new Set(r.signals.map((s) => SIGNALS[s.type].label))], environment: r.environment,
    storageKeys: [], inlineSignals: [], pageTextLength: r.textLength ?? null,
    requestCount: r.network?.requestCount ?? null, failedRequestCount: r.network?.failedRequestCount ?? null,
    resourceCount: r.network?.requestCount ?? null, consentState: r.consentState,
    scannerVersion: r.scannerVersion, scoreVersion: r.scoreVersion, privacyScore: r.privacyScore, tookMs: r.durationMs,
  };
}
