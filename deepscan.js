import puppeteer from "puppeteer";
import { normalizeUrl, classifyTrackers, scoreResult, responseState } from "./scanner.js";
import { classifyFields, collectVisibleFields } from "./fields.js";
import { isThirdParty } from "./domains.js";

const NAV_TIMEOUT_MS = 25000;
const SETTLE_MS = 2500; // let late-firing trackers/pixels run after load

/**
 * Injected into the page BEFORE any site code runs. It wraps the browser APIs
 * commonly used for device fingerprinting and records which ones the site calls,
 * so we can report what the site actively learns about the visitor in real time.
 */
function fingerprintProbe() {
  // Snapshot the scanner's environment before installing any hooks.
  let env = {};
  try {
    env = {
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      language: navigator.language,
      screen: `${screen.width}x${screen.height}`,
      viewport: `${innerWidth}x${innerHeight}`,
      platform: navigator.platform,
    };
  } catch {}
  window.__pl = { fp: new Set(), env };
  const mark = (label) => window.__pl.fp.add(label);
  const wrap = (obj, name, label) => {
    try {
      const orig = obj[name];
      if (typeof orig !== "function") return;
      obj[name] = function (...args) { mark(label); return orig.apply(this, args); };
    } catch {}
  };
  const getter = (proto, name, label) => {
    try {
      const d = Object.getOwnPropertyDescriptor(proto, name);
      if (!d || !d.get) return;
      Object.defineProperty(proto, name, { ...d, get() { mark(label); return d.get.call(this); } });
    } catch {}
  };

  // Canvas fingerprinting
  wrap(HTMLCanvasElement.prototype, "toDataURL", "Canvas image export");
  wrap(HTMLCanvasElement.prototype, "toBlob", "Canvas image export");
  wrap(CanvasRenderingContext2D.prototype, "getImageData", "Canvas pixel readback");
  // WebGL (GPU) fingerprinting
  if (window.WebGLRenderingContext) wrap(WebGLRenderingContext.prototype, "getParameter", "WebGL parameter read");
  if (window.WebGL2RenderingContext) wrap(WebGL2RenderingContext.prototype, "getParameter", "WebGL parameter read");
  // Audio fingerprinting
  if (window.OfflineAudioContext) wrap(OfflineAudioContext.prototype, "createDynamicsCompressor", "Audio processing API");
  if (window.AudioContext) wrap(AudioContext.prototype, "createOscillator", "Audio processing API");
  // Device / hardware probing
  getter(Navigator.prototype, "hardwareConcurrency", "CPU core count");
  getter(Navigator.prototype, "deviceMemory", "Device memory size");
  getter(Navigator.prototype, "platform", "OS platform");
  getter(Navigator.prototype, "plugins", "Installed plugins");
  getter(Navigator.prototype, "languages", "Language list");
  getter(Screen.prototype, "width", "Screen resolution");
  getter(Screen.prototype, "height", "Screen resolution");
  getter(Screen.prototype, "colorDepth", "Screen color depth");
  // Sensitive capabilities
  wrap(Navigator.prototype, "getBattery", "Battery status");
  if (navigator.permissions) wrap(navigator.permissions, "query", "Permission probing");
  if (navigator.geolocation) wrap(navigator.geolocation, "getCurrentPosition", "Geolocation request");
  if (window.RTCPeerConnection) wrap(window.RTCPeerConnection.prototype, "createDataChannel", "WebRTC data channel");
}

export async function deepScan(input) {
  const url = normalizeUrl(input);
  const started = Date.now();

  const browser = await puppeteer.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
  });

  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    await page.setUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    );
    await page.evaluateOnNewDocument(fingerprintProbe);

    const requestUrls = [];
    const observedUrls = [];
    let failedRequestCount = 0;
    page.on("request", (req) => requestUrls.push(req.url()));
    page.on("requestfailed", () => failedRequestCount++);

    let status = 0;
    let timedOut = false;
    page.on("response", (resp) => {
      const req = resp.request();
      if (req.isNavigationRequest() && req.frame() === page.mainFrame()) {
        status = resp.status();
      } else {
        observedUrls.push(resp.url());
      }
    });

    try {
      const resp = await page.goto(url.href, { waitUntil: "networkidle2", timeout: NAV_TIMEOUT_MS });
      if (resp) status = resp.status();
    } catch (err) {
      if (err.name !== "TimeoutError") throw new Error(`Could not load ${url.hostname}: ${err.message}`);
      timedOut = true;
    }
    await new Promise((r) => setTimeout(r, SETTLE_MS));

    const title = await page.title().catch(() => "");
    const scanStatus = responseState(status, title, timedOut);
    let finalUrl;
    try { finalUrl = new URL(page.url()); } catch { finalUrl = url; }
    if (!["http:", "https:"].includes(finalUrl.protocol)) finalUrl = url;

    let probe = { fp: [], env: {}, localStorage: [], sessionStorage: [] };
    let dataFromYou = [];
    let cookies = [];
    let knownTrackers = [];
    let otherThirdParty = [];
    if (scanStatus === "complete" || scanStatus === "partial") {
      const signals = new Set();
      for (const frame of page.frames()) {
        const fp = await frame.evaluate(() => Array.from(window.__pl?.fp || [])).catch(() => null);
        if (fp) fp.forEach((signal) => signals.add(signal));
      }
      const mainProbe = await page.evaluate(() => {
        let localStorage = [], sessionStorage = [];
        try { localStorage = Object.keys(window.localStorage); } catch {}
        try { sessionStorage = Object.keys(window.sessionStorage); } catch {}
        return { env: window.__pl?.env || {}, localStorage, sessionStorage };
      }).catch(() => ({ env: {}, localStorage: [], sessionStorage: [] }));
      probe = { ...mainProbe, fp: [...signals] };
      const fields = await page.evaluate(collectVisibleFields).catch(() => []);
      dataFromYou = classifyFields(fields);
      // Each scan uses a fresh browser, so this includes cookies from embedded
      // origins as well as the top-level page. Never return cookie values.
      cookies = (await browser.defaultBrowserContext().cookies()).map((c) => ({
        name: c.name, domain: c.domain, persistent: c.expires > 0,
        thirdParty: isThirdParty(c.domain, finalUrl.hostname), httpOnly: c.httpOnly,
      }));
      ({ knownTrackers, otherThirdParty } = classifyTrackers(observedUrls, finalUrl.hostname));
    }

    const result = {
      mode: "deep",
      url: finalUrl.href,
      requestedUrl: url.href,
      domain: finalUrl.hostname,
      scanStatus,
      timedOut,
      scannedAt: new Date().toISOString(),
      status,
      knownTrackers,
      otherThirdParty,
      cookies,
      dataFromYou,
      fingerprinting: probe.fp,
      environment: probe.env,
      storageKeys: [...probe.localStorage, ...probe.sessionStorage],
      requestCount: requestUrls.length,
      failedRequestCount,
      resourceCount: requestUrls.length,
      inlineSignals: [],
      tookMs: Date.now() - started,
    };
    result.privacyScore = scoreResult(result);
    return result;
  } finally {
    await browser.close();
  }
}
