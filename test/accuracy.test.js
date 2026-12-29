import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { rootDomain, isThirdParty, matchesTracker } from "../domains.js";
import { classifyFields } from "../fields.js";
import { classifyTrackers, responseState, scoreResult, scanUrl } from "../scanner.js";
import { deepScan } from "../deepscan.js";
import { startFixture } from "./fixtures/site.js";

test("registrable domains respect public and private suffixes", () => {
  assert.equal(rootDomain("ads.example.co.in"), "example.co.in");
  assert.equal(isThirdParty("ads.other.co.in", "www.example.co.in"), true);
  assert.equal(isThirdParty(".cdn.example.co.in", "www.example.co.in"), false);
  assert.equal(isThirdParty("one.github.io", "two.github.io"), true);
  assert.equal(rootDomain("127.0.0.1"), "127.0.0.1");
});

test("tracker rules match host boundaries and explicit paths only", () => {
  const classify = (url) => classifyTrackers([url], "example.org").knownTrackers;
  assert.equal(classify("https://login.example.net/?next=https://google-analytics.com").length, 0);
  assert.equal(classify("https://login.example.net/google-analytics.com").length, 0);
  assert.equal(classify("https://notgoogle-analytics.com/").length, 0);
  assert.equal(classify("https://www.google-analytics.com/collect").length, 1);
  assert.equal(matchesTracker(new URL("https://facebook.com/tr?id=1"), "facebook.com/tr"), true);
  assert.equal(matchesTracker(new URL("https://facebook.com/trick"), "facebook.com/tr"), false);
  assert.equal(classifyTrackers(["https://bing.com/"], "bing.com").knownTrackers.length, 0);
});

test("field classification avoids substrings and hidden inputs", () => {
  assert.deepEqual(classifyFields([{ name: "hotel" }, { id: "scorecard" }, { type: "hidden", name: "phone" }]), []);
  // Email, search and travel fields are not requests for a postal address or a name.
  assert.deepEqual(classifyFields([{ id: "city_from" }, { name: "file_name" }, { placeholder: "Domain name" }, { name: "electricity" }]), []);
  assert.deepEqual(classifyFields([{ placeholder: "Email address" }]).map((f) => f.label), ["Email address"]);
  assert.equal(classifyFields([{ name: "firstName" }])[0].label, "Name");
  assert.equal(classifyFields([{ id: "shipping-address" }])[0].label, "Postal address");
  assert.equal(classifyFields([{ type: "tel" }])[0].label, "Phone number");
  assert.equal(classifyFields([{ autocomplete: "cc-number" }])[0].label, "Payment / card details");
});

test("blocked, failed and partial scans never receive a score", () => {
  assert.equal(responseState(403), "blocked");
  assert.equal(responseState(200, "Just a moment..."), "blocked");
  assert.equal(responseState(200, "Shop", false, { "cf-mitigated": "challenge" }), "blocked");
  assert.equal(responseState(200, "Security checklist for teams"), "complete");
  assert.equal(responseState(503), "failed");
  assert.equal(responseState(200, "", true), "partial");
  for (const scanStatus of ["blocked", "failed", "partial"]) {
    assert.equal(scoreResult({ scanStatus, mode: "deep" }), null);
  }
  assert.equal(scoreResult({ scanStatus: "complete", mode: "fast" }), null);
});

test("the original Puppeteer scanner keeps working behind the network guard", async (t) => {
  const site = await startFixture();
  // Puppeteer has no per-visit certificate option here, so these pages use HTTP.
  const scan = (path) => deepScan(site.url(path).replace("https:", "http:"), site.guardOptions);
  try {
    let clean;
    try { clean = await scan("/clean"); } catch (err) {
      if (/Could not find Chrome/i.test(err.message) && !process.env.REQUIRE_BROWSERS) return t.skip("Puppeteer's Chrome is not installed");
      throw err;
    }
    assert.equal(clean.scanStatus, "complete");
    assert.deepEqual([clean.fingerprinting, clean.cookies, clean.dataFromYou, clean.knownTrackers], [[], [], [], []]);
    assert.equal(clean.privacyScore, 100);
    assert.deepEqual((await scan("/one-api")).fingerprinting, ["OS platform"]);
    assert.deepEqual((await scan("/forms")).dataFromYou.map((f) => f.label).sort(), ["Email address", "Payment / card details"]);
    const blocked = await scan("/blocked");
    assert.equal(blocked.scanStatus, "blocked");
    assert.deepEqual([blocked.privacyScore, blocked.knownTrackers, blocked.cookies], [null, null, null]);
    assert.equal((await scan("/captcha-text")).errorCode, "challenge_suspected");
    await assert.rejects(scan("/redirect-metadata"), (err) => err.code === "prohibited_address");
    assert.ok(!site.hits.some((h) => h.startsWith("169.254")));
    // Any browser is over this limit. The scan must end, and the server must not.
    process.env.SCAN_MEMORY_LIMIT_MB = "20";
    try { await assert.rejects(scan("/clean"), (err) => err.code === "memory_limit"); } finally { delete process.env.SCAN_MEMORY_LIMIT_MB; }
    assert.equal((await scan("/clean")).scanStatus, "complete");
  } finally { await site.close(); }
});

test("the static scanner discloses its limits and follows redirects safely", async () => {
  const site = await startFixture();
  const options = { ...site.guardOptions, rejectUnauthorized: false };
  try {
    const page = await scanUrl(site.url("/analytics"), options);
    assert.deepEqual([page.scanStatus, page.errorCode, page.privacyScore, page.fingerprinting], ["partial", "static_scan", null, null]);
    assert.match(page.limitations, /cannot see/);
    assert.equal(page.knownTrackers[0].owner, "Google");
    const blocked = await scanUrl(site.url("/blocked"), options);
    assert.deepEqual([blocked.scanStatus, blocked.privacyScore, blocked.knownTrackers], ["blocked", null, null]);
    await assert.rejects(scanUrl(site.url("/redirect-private"), options), (err) => err.code === "prohibited_address");
  } finally { await site.close(); }
});

test("a page built to be slow is given up on without freezing the server", async () => {
  const server = http.createServer((_req, res) => res.end("<div>".repeat(80000))).listen(0);
  await new Promise((r) => server.once("listening", r));
  let ticks = 0;
  const clock = setInterval(() => ticks++, 50);
  try {
    await assert.rejects(scanUrl("http://slow.example/", {
      lookup: async () => [{ address: "8.8.8.8" }],
      dial: () => ({ host: "127.0.0.1", port: server.address().port }),
      parseTimeoutMs: 1000,
    }), (err) => err.code === "page_too_complex");
    assert.ok(ticks >= 5, `the server answered other work only ${ticks} times`);
  } finally { clearInterval(clock); server.close(); }
});
