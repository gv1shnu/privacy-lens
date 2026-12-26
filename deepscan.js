// The original Puppeteer scanner. It shares its collectors with visit.js.
import { browserEnv } from "./browsers/env.js";
import { watchMemory } from "./browsers/memory.js";
import puppeteer from "puppeteer";
import { normalizeUrl, classifyTrackers, scoreResult } from "./scanner.js";
import { responseState, blockedCode, looksLikeChallenge } from "./status.js";
import { classifyFields, collectVisibleFields } from "./fields.js";
import { describeCookies } from "./collectors/cookies.js";
import { SIGNALS, installSignalHooks, collectSignals } from "./collectors/signals.js";
import { startGuard, resolvePublic, assertScannableUrl, GUARD_HEADER } from "./security/netguard.js";
import { SCANNER_VERSION, SCORE_VERSION } from "./version.js";

const NAV_TIMEOUT_MS = 25000;
const SETTLE_MS = 2500; // let late-firing trackers/pixels run after load

export async function deepScan(input, guardOptions = {}) {
  const url = assertScannableUrl(normalizeUrl(input), guardOptions.ports);
  await resolvePublic(url.hostname, guardOptions);
  const started = Date.now();
  const guard = await startGuard(guardOptions);
  let browser, memory;
  try {
    browser = await puppeteer.launch({
      headless: true,
      env: browserEnv(),
      executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
      args: [
        `--proxy-server=${guard.url}`, "--proxy-bypass-list=<-loopback>",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        // Recent Chrome warns before opening an http:// address and never loads it.
        "--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable,IsolateOrigins,site-per-process",
        // One process for all frames. Advertising frames otherwise double the memory, and
        // the profile is empty, so the frames have nothing to keep from each other.
        "--disable-site-isolation-trials", "--renderer-process-limit=1", "--no-zygote", "--disable-gpu",
        "--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage",
      ],
    });
    memory = watchMemory(browser.process()?.pid);
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    await page.evaluateOnNewDocument(installSignalHooks);

    const requestUrls = [];
    const observedUrls = [];
    let failedRequestCount = 0;
    let mainHost = url.hostname;
    page.on("request", (req) => {
      requestUrls.push(req.url());
      if (req.isNavigationRequest() && req.frame() === page.mainFrame()) mainHost = new URL(req.url()).hostname;
    });
    page.on("requestfailed", () => failedRequestCount++);

    let status = 0;
    let headers = {};
    let guarded = null; // set when the network guard refused the page itself
    let timedOut = false;
    page.on("response", (resp) => {
      const req = resp.request();
      const refusal = resp.headers()[GUARD_HEADER] || null;
      if (req.isNavigationRequest() && req.frame() === page.mainFrame()) {
        status = resp.status();
        headers = resp.headers();
        guarded = refusal;
      }
      if (!refusal) observedUrls.push(resp.url());
    });

    try {
      const resp = await page.goto(url.href, { waitUntil: "networkidle2", timeout: NAV_TIMEOUT_MS });
      if (resp) status = resp.status();
    } catch (err) {
      const reason = guard.codeFor(mainHost);
      if (reason) throw Object.assign(new Error(`Could not load ${mainHost} (${reason})`), { code: reason });
      if (err.name !== "TimeoutError") throw new Error(`Could not load ${url.hostname}: ${err.message}`);
      timedOut = true;
    }
    await new Promise((r) => setTimeout(r, SETTLE_MS));

    if (guarded) throw Object.assign(new Error(`Refused to load ${url.hostname} (${guarded})`), { code: guarded });

    const title = await page.title().catch(() => "");
    let scanStatus = responseState(status, title, timedOut, headers);
    let errorCode = scanStatus === "blocked" ? blockedCode(status, headers) : scanStatus === "failed" ? "http_error" : timedOut ? "navigation_timeout" : null;
    let finalUrl;
    try { finalUrl = new URL(page.url()); } catch { finalUrl = url; }
    if (!["http:", "https:"].includes(finalUrl.protocol)) finalUrl = url;

    // Null means "not measured". Only a usable page replaces it.
    let evidence = null, pageTextLength = null, dataFromYou = null, cookies = null, knownTrackers = null, otherThirdParty = null, storageKeys = null;
    if (scanStatus === "complete" || scanStatus === "partial") {
      const attempt = async (fn) => {
        try { return await fn(); } catch { scanStatus = "partial"; errorCode ||= "collection_incomplete"; return null; }
      };
      evidence = await attempt(() => collectSignals(page));
      dataFromYou = await attempt(async () => classifyFields(await page.evaluate(collectVisibleFields)));
      // A fresh browser per scan, so this is every cookie the visit created.
      cookies = await attempt(async () => describeCookies(await browser.defaultBrowserContext().cookies(), finalUrl.hostname));
      storageKeys = await page.evaluate(() => [...Object.keys(localStorage), ...Object.keys(sessionStorage)]).catch(() => null);
      const text = await page.evaluate(() => (document.body?.innerText || "").trim()).catch(() => null);
      pageTextLength = text?.length ?? null;
      if (scanStatus === "complete" && text !== null && looksLikeChallenge(text, page.frames().map((f) => f.url()))) {
        scanStatus = "partial";
        errorCode = "challenge_suspected";
      }
      ({ knownTrackers, otherThirdParty } = classifyTrackers(observedUrls.filter((u) => guard.reached(new URL(u).hostname)), finalUrl.hostname));
    }

    const result = {
      mode: "deep",
      engine: "puppeteer",
      browser: "chrome",
      browserVersion: (await browser.version()).replace(/^.*\//, ""),
      url: finalUrl.href,
      requestedUrl: url.href,
      domain: finalUrl.hostname,
      scanStatus,
      errorCode,
      timedOut,
      scannedAt: new Date().toISOString(),
      status,
      knownTrackers,
      otherThirdParty,
      cookies,
      dataFromYou,
      signals: evidence?.signals ?? null,
      unsupportedSignals: evidence?.unsupported ?? null,
      fingerprinting: evidence && [...new Set(evidence.signals.map((s) => SIGNALS[s.type].label))],
      environment: evidence?.environment ?? null,
      storageKeys,
      pageTextLength,
      requestCount: requestUrls.length,
      failedRequestCount,
      resourceCount: requestUrls.length,
      inlineSignals: [],
      consentState: "not_interacted",
      scannerVersion: SCANNER_VERSION,
      scoreVersion: SCORE_VERSION,
      tookMs: Date.now() - started,
    };
    result.privacyScore = scoreResult(result);
    return result;
  } catch (err) {
    if (memory?.exceeded) throw Object.assign(new Error("The page needs more memory than this server has."), { code: "memory_limit" });
    throw err;
  } finally {
    memory?.stop();
    await browser?.close().catch(() => {});
    await guard.close();
  }
}
