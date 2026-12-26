import express from "express";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { scanUrl, normalizeUrl } from "./scanner.js";
import { deepScan } from "./deepscan.js";
import { visitSite, toWebResult } from "./visit.js";
import { createQueue } from "./queue.js";
import { memoryLimit } from "./browsers/memory.js";
import { BROWSERS, installedBrowsers } from "./browsers/index.js";
import { assertScannableUrl, resolvePublic } from "./security/netguard.js";
import { ERROR_REASONS } from "./status.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MAX_ACTIVE_SCANS = Number(process.env.MAX_ACTIVE_SCANS) || (memoryLimit() < 800 ? 1 : 2);
// Below this, a page that "loaded" is often an error text or a stand-in for bots.
const NEARLY_EMPTY = 50;
const SITE_ORIGIN = "https://www.vishnugandarapu.in";

export function createApp({ deep = deepScan, fast = scanUrl, visit = visitSite, check = resolvePublic, queueOptions } = {}) {
  const app = express();
  const queue = createQueue({ slots: MAX_ACTIVE_SCANS, ...queueOptions });
  app.disable("x-powered-by");
  app.use(express.static(join(__dirname, "public")));
  // The page is also served from GitHub Pages, which calls this API across origins.
  app.use("/api", (req, res, next) => {
    res.set("Access-Control-Allow-Origin", SITE_ORIGIN);
    if (req.method !== "OPTIONS") return next();
    res.set({ "Access-Control-Allow-Methods": "GET, POST", "Access-Control-Allow-Headers": "Content-Type" }).sendStatus(204);
  });

  const badBrowser = (browser) => browser !== undefined && !BROWSERS.includes(browser);
  const browserError = { ok: false, error: `Unknown browser. Use one of: ${BROWSERS.join(", ")}` };
  const refuse = (res, err) => res.status(400).json({ ok: false, error: err.message, errorCode: err.code || null });

  // Without `browser` this is the original scan: mode "fast" is static, anything
  // else is the Puppeteer deep scan. `browser` selects a Playwright engine.
  async function runScan({ url: address, browser, mode }) {
    const started = Date.now();
    const url = assertScannableUrl(normalizeUrl(address));
    await check(url.hostname);
    let result;
    if (mode === "fast") {
      result = await fast(url.href);
    } else if (browser) {
      result = toWebResult(await visit(url.href, { browser }));
    } else {
      try {
        result = await deep(url.href);
      } catch (err) {
        // A refused address stays refused. Only browser trouble falls back.
        if (ERROR_REASONS[err.code]) throw err;
        result = await fast(url.href);
        result.degraded = err.code === "memory_limit"
          ? "This page is too heavy for the browser on this server, so this is a static scan with limited visibility."
          : "The browser scan failed, so this is a static scan with limited visibility.";
      }
    }
    if (result.scanStatus === "complete" && result.pageTextLength != null && result.pageTextLength < NEARLY_EMPTY) {
      Object.assign(result, { scanStatus: "partial", errorCode: "nearly_empty_page", privacyScore: null });
    }
    result.tookMs ??= Date.now() - started;
    result.statusReason = ERROR_REASONS[result.errorCode] || result.limitations || null;
    return result;
  }

  // One request that waits for its result. It never jumps ahead of the queue.
  app.get("/api/scan", async (req, res) => {
    if (badBrowser(req.query.browser)) return res.status(400).json(browserError);
    const running = queue.runNow(() => runScan(req.query));
    if (!running) {
      return res.status(429).set("Retry-After", "30").json({ ok: false, error: "The scanner is busy. Please try again shortly." });
    }
    try {
      res.json({ ok: true, result: await running });
    } catch (err) {
      refuse(res, err);
    }
  });

  // The page uses these two: ask for a scan, then ask how it is going.
  app.post("/api/scans", express.json({ limit: "8kb" }), async (req, res) => {
    const { url: address, browser, mode } = req.body || {};
    if (badBrowser(browser)) return res.status(400).json(browserError);
    try {
      if (typeof address !== "string") throw new Error("Please give a website address.");
      const url = assertScannableUrl(normalizeUrl(address));
      await check(url.hostname);
      const kind = mode === "fast" ? "fast" : browser || "deep";
      const scan = queue.add(`${kind} ${url.href}`, address.trim(), () => runScan({ url: address, browser, mode }));
      if (!scan) {
        return res.status(429).set("Retry-After", "60").json({ ok: false, error: "Too many scans are waiting. Please try again in a few minutes." });
      }
      res.status(202).json({ ok: true, scan });
    } catch (err) {
      refuse(res, err);
    }
  });
  app.get("/api/scans/:id", (req, res) => {
    const scan = queue.get(req.params.id);
    res.set("Cache-Control", "no-store");
    if (!scan) return res.status(404).json({ ok: false, error: "This scan is no longer on the server. Results are kept for about 30 minutes. Please scan the site again." });
    res.json({ ok: true, scan });
  });

  app.get("/api/browsers", (_req, res) => res.json({ ok: true, supported: BROWSERS, installed: installedBrowsers() }));
  app.get("/api/health", (_req, res) => res.json({ ok: true }));
  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = process.env.PORT || 3000;
  createApp().listen(port, () => console.log(`Privacy Lens running on http://localhost:${port}`));
}
