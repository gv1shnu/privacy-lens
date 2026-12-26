import { existsSync } from "node:fs";
import playwright from "playwright";
import { browserEnv } from "./env.js";

export const ENGINES = ["chromium", "firefox", "webkit"];

// Cookie rules decide what can be observed, so each visit records them. These
// are Playwright's own defaults for each engine and are not overridden.
const COOKIE_POLICY = {
  chromium: "playwright-chromium-default",
  firefox: "playwright-firefox-default",
  webkit: "playwright-webkit-default",
};

export function isInstalled(engine) {
  try { return existsSync(playwright[engine].executablePath()); } catch { return false; }
}

function launchOptions(engine, proxy) {
  const options = { headless: true, proxy: { server: proxy }, timeout: 30000, env: browserEnv() };
  if (engine === "chromium") {
    // Chromium's sandbox cannot start as root. Keep it on everywhere else.
    options.chromiumSandbox = process.env.CHROMIUM_SANDBOX
      ? process.env.CHROMIUM_SANDBOX !== "0"
      : process.getuid?.() !== 0;
    // WebRTC would otherwise send UDP around the guard proxy.
    options.args = ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"];
  }
  if (engine === "firefox") {
    options.firefoxUserPrefs = {
      "media.peerconnection.ice.proxy_only": true,
      "network.dns.disablePrefetch": true,
      "network.http.http3.enable": false,
      "network.trr.mode": 5,
    };
  }
  return options;
}

/** Playwright fills in "Lax" when a site set no SameSite. Chromium itself says so. */
async function chromiumCookies(context, page) {
  const session = await context.newCDPSession(page);
  try { return (await session.send("Network.getAllCookies")).cookies; } finally { await session.detach().catch(() => {}); }
}

/** One visit gets its own browser process and its own empty context. */
export async function openVisit(engine, { proxy, contextOptions = {}, initScript }) {
  const browser = await playwright[engine].launch(launchOptions(engine, proxy));
  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      locale: "en-US",
      acceptDownloads: false,
      permissions: [],
      ...contextOptions,
    });
    await context.addInitScript(initScript);
    const page = await context.newPage();
    context.on("page", (popup) => { if (popup !== page) popup.close().catch(() => {}); });
    return {
      page,
      context,
      browserVersion: browser.version(),
      cookiePolicy: COOKIE_POLICY[engine],
      cookies: () => (engine === "chromium" ? chromiumCookies(context, page) : context.cookies()),
      close: () => browser.close(),
    };
  } catch (err) {
    await browser.close();
    throw err;
  }
}
