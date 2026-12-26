// Controlled pages that every browser engine must read the same way.
import test from "node:test";
import assert from "node:assert/strict";
import { installedBrowsers } from "../../browsers/index.js";
import { visitSite } from "../../visit.js";
import { countTrackers } from "../../collectors/network.js";
import { startFixture } from "./site.js";

export function runBrowserSuite(browser) {
  const installed = installedBrowsers();
  // REQUIRE_BROWSERS turns a missing engine into a failure, so CI cannot skip one quietly.
  if ((process.env.REQUIRE_BROWSERS || "").split(",").includes(browser)) {
    test(`${browser} is installed`, () => assert.ok(installed.includes(browser)));
  }
  test(browser, { skip: !installed.includes(browser) && "browser not installed", timeout: 180000 }, async (t) => {
    const site = await startFixture();
    const visit = (path, extra = {}) => visitSite(site.url(path), {
      browser, observationMs: 400, guardOptions: site.guardOptions, contextOptions: site.contextOptions, ...extra,
    });
    const types = (r) => [...new Set(r.signals.map((s) => s.type))];
    try {
      await t.test("a clean page has no findings", async () => {
        const r = await visit("/clean");
        assert.equal(r.scanStatus, "complete");
        assert.deepEqual([r.signals, r.cookies, r.forms, r.network.observations, r.network.otherThirdPartyHosts], [[], [], [], [], []]);
        assert.equal(r.privacyScore, 100);
        assert.ok(r.browserVersion);
        assert.ok(r.environment.platform);
        assert.ok(r.textLength > 300);
      });
      await t.test("one API call is one signal and costs no score", async () => {
        const r = await visit("/one-api");
        assert.deepEqual(r.signals, [{ type: "platform_read", evidenceSource: "main_frame", callerHost: "shop.example.co.in" }]);
        assert.equal(r.privacyScore, 100);
      });
      await t.test("drawing on a canvas is not a signal, exporting it is", async () => {
        assert.deepEqual((await visit("/canvas-draw")).signals, []);
        assert.deepEqual(types(await visit("/canvas-export")), ["canvas_export"]);
      });
      await t.test("a signal names the script host that made the call", async () => {
        const r = await visit("/third-party-script");
        assert.deepEqual(r.signals, [{ type: "screen_size_read", evidenceSource: "main_frame", callerHost: "cdn.widgets.example.net" }]);
      });
      await t.test("a known analytics endpoint is matched with its evidence", async () => {
        const r = await visit("/analytics");
        assert.equal(r.network.observations.length, 1);
        const [o] = r.network.observations;
        assert.deepEqual([o.provider, o.observedHost, o.matchedRule], ["Google", "www.google-analytics.com", "google-analytics.com"]);
        assert.equal(countTrackers(r.network.observations), 1);
        assert.equal(r.privacyScore, 95);
      });
      await t.test("a host whose connection broke did not respond", async () => {
        const r = await visit("/broken-host");
        assert.equal(r.scanStatus, "complete");
        assert.deepEqual(r.network.otherThirdPartyHosts, []);
      });
      await t.test("a tracker name in a query string is not a tracker", async () => {
        const r = await visit("/tracker-in-query");
        assert.deepEqual(r.network.observations, []);
        assert.deepEqual(r.network.otherThirdPartyHosts, ["img.other.co.in"]);
      });
      await t.test("first-party cookie metadata, never its value", async () => {
        const r = await visit("/cookie");
        assert.equal(r.cookies.length, 1);
        const { name, domain, ...flags } = r.cookies[0];
        assert.deepEqual(flags, { thirdParty: false, persistent: true, secure: true, httpOnly: true, sameSite: "Lax" });
        assert.ok(!JSON.stringify(r).includes("SECRETVALUE"));
      });
      await t.test("a SameSite setting that the site never sent is unknown where the engine allows it", async () => {
        // WebKit reports its own default, which the documentation says.
        const [c] = (await visit("/plain-cookie")).cookies;
        assert.deepEqual([c.secure, c.persistent, c.sameSite], [false, false, browser === "webkit" ? "Lax" : null]);
      });
      await t.test("an embedded third-party cookie follows the engine's policy", async () => {
        const r = await visit("/embedded-cookie");
        assert.equal(r.scanStatus, "complete");
        t.diagnostic(`${browser}: third-party cookie ${r.cookies.length ? "stored" : "refused"}`);
        // Chromium and Firefox store it. WebKit blocks third-party cookies.
        assert.equal(r.cookies.filter((c) => c.thirdParty).length, browser === "webkit" ? 0 : 1);
        assert.ok(!JSON.stringify(r).includes("SECRETVALUE"));
      });
      await t.test("unrelated .co.in domains are third parties", async () => {
        assert.deepEqual((await visit("/other-co-in")).network.otherThirdPartyHosts, ["ads.other.co.in"]);
      });
      await t.test("hidden and misleading fields are ignored", async () => {
        const r = await visit("/forms");
        assert.deepEqual(r.forms.map((f) => f.label).sort(), ["Email address", "Payment / card details"]);
      });
      await t.test("blocked, challenge, error and non-page responses have nulls and no score", async () => {
        for (const [path, status, code] of [
          ["/blocked", "blocked", "access_denied"], ["/challenge", "blocked", "challenge_page"], ["/challenge-200", "blocked", "challenge_page"],
          ["/error", "failed", "http_error"], ["/pdf", "unsupported", "not_html"],
        ]) {
          const r = await visit(path);
          assert.deepEqual([path, r.scanStatus, r.errorCode], [path, status, code]);
          assert.deepEqual([r.network, r.cookies, r.signals, r.forms, r.privacyScore], [null, null, null, null, null]);
        }
      });
      await t.test("a suspected challenge is partial, not clean", async () => {
        for (const path of ["/maybe-challenge", "/captcha-text"]) {
          const r = await visit(path);
          assert.deepEqual([r.scanStatus, r.errorCode, r.privacyScore], ["partial", "challenge_suspected", null], path);
        }
      });
      await t.test("timeouts are failed or partial", async () => {
        const none = await visit("/hang", { navigationTimeoutMs: 1500 });
        assert.deepEqual([none.scanStatus, none.errorCode, none.network], ["failed", "navigation_timeout", null]);
        const some = await visit("/slow-image", { navigationTimeoutMs: 2500 });
        assert.deepEqual([some.scanStatus, some.errorCode, some.privacyScore], ["partial", "navigation_timeout", null]);
      });
      await t.test("redirects to prohibited addresses are refused", async () => {
        for (const path of ["/redirect-private", "/redirect-metadata"]) {
          const r = await visit(path);
          assert.deepEqual([path, r.scanStatus, r.errorCode], [path, "failed", "prohibited_address"]);
        }
        assert.ok(!site.hits.some((h) => h.startsWith("internal.") || h.startsWith("169.254")));
      });
      await t.test("prohibited subresources never connect and are not findings", async () => {
        const r = await visit("/private-subresource");
        assert.equal(r.scanStatus, "complete");
        assert.deepEqual(r.network.otherThirdPartyHosts, []);
        const refused = r.network.guardRefusals.map((g) => g.host);
        assert.ok(refused.includes("127.0.0.1"), refused.join());
        assert.ok(refused.includes("internal.example.net"), refused.join());
        assert.ok(!site.hits.some((h) => h.includes("secret.png") || h.startsWith("internal.") || h.includes("::1")));
      });
      await t.test("missing browser APIs are reported as unsupported", async () => {
        const r = await visit("/unsupported-api");
        const chromium = browser === "chromium";
        assert.equal(r.unsupportedSignals.includes("battery_read"), !chromium);
        assert.equal(r.unsupportedSignals.includes("device_memory_read"), !chromium);
        assert.deepEqual(types(r).sort(), chromium ? ["battery_read", "device_memory_read"] : []);
      });
      await t.test("a domain that does not resolve is failed", async () => {
        const r = await visitSite("https://missing.example.net/", { browser, guardOptions: site.guardOptions });
        assert.deepEqual([r.scanStatus, r.errorCode], ["failed", "dns_error"]);
      });
    } finally { await site.close(); }
  });
}
