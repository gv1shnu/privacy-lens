import express from "express";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { scanUrl, normalizeUrl } from "./scanner.js";
import { deepScan } from "./deepscan.js";
import { visitSite, toWebResult } from "./visit.js";
import { memoryLimit } from "./browsers/memory.js";
import { BROWSERS, installedBrowsers } from "./browsers/index.js";
import { assertScannableUrl, resolvePublic } from "./security/netguard.js";
import { ERROR_REASONS } from "./status.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MAX_ACTIVE_SCANS = Number(process.env.MAX_ACTIVE_SCANS) || (memoryLimit() < 800 ? 1 : 2);
// Below this, a page that "loaded" is often an error text or a stand-in for bots.
const NEARLY_EMPTY = 50;

export function createApp({ deep = deepScan, fast = scanUrl, visit = visitSite, check = resolvePublic } = {}) {
  const app = express();
  let active = 0;
  app.disable("x-powered-by");
  app.use(express.static(join(__dirname, "public")));

  // Without `browser` this is the original route: ?mode=fast is static, anything
  // else is the Puppeteer deep scan. ?browser= selects a Playwright engine.
  app.get("/api/scan", async (req, res) => {
    const { browser, mode } = req.query;
    if (browser !== undefined && !BROWSERS.includes(browser)) {
      return res.status(400).json({ ok: false, error: `Unknown browser. Use one of: ${BROWSERS.join(", ")}` });
    }
    if (active >= MAX_ACTIVE_SCANS) {
      return res.status(429).set("Retry-After", "30").json({ ok: false, error: "The scanner is busy. Please try again shortly." });
    }
    active++;
    const started = Date.now();
    try {
      const url = assertScannableUrl(normalizeUrl(req.query.url));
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
      res.json({ ok: true, result });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message, errorCode: err.code || null });
    } finally {
      active--;
    }
  });

  app.get("/api/browsers", (_req, res) => res.json({ ok: true, supported: BROWSERS, installed: installedBrowsers() }));
  app.get("/api/health", (_req, res) => res.json({ ok: true }));
  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = process.env.PORT || 3000;
  createApp().listen(port, () => console.log(`Privacy Lens running on http://localhost:${port}`));
}
