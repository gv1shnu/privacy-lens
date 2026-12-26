// The browser adapter interface. An adapter provides:
//   engines                     names it can run
//   isInstalled(engine)         whether the browser binary is present
//   openVisit(engine, options)  a visit: { page, context, browserVersion,
//                               cookiePolicy, cookies(), close() }
// The page must offer the Playwright page and frame interface. Everything after
// that point (collection, classification, status) is shared between engines.
import * as playwrightAdapter from "./playwright.js";

export const BROWSERS = playwrightAdapter.ENGINES;

export function getAdapter(browser) {
  if (!BROWSERS.includes(browser)) throw new Error(`Unknown browser. Use one of: ${BROWSERS.join(", ")}`);
  return playwrightAdapter;
}

export const installedBrowsers = () => BROWSERS.filter((b) => getAdapter(b).isInstalled(b));
