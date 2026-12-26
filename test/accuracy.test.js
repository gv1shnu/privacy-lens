import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { rootDomain, isThirdParty, matchesTracker } from "../domains.js";
import { classifyFields } from "../fields.js";
import { classifyTrackers, responseState, scoreResult, scanUrl } from "../scanner.js";
import { deepScan } from "../deepscan.js";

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
  assert.equal(classifyFields([{ type: "tel" }])[0].label, "Phone number");
  assert.equal(classifyFields([{ autocomplete: "cc-number" }])[0].label, "Payment / card details");
});

test("blocked, failed and partial scans never receive a score", () => {
  assert.equal(responseState(403), "blocked");
  assert.equal(responseState(200, "Just a moment..."), "blocked");
  assert.equal(responseState(503), "failed");
  assert.equal(responseState(200, "", true), "partial");
  for (const scanStatus of ["blocked", "failed", "partial"]) {
    assert.equal(scoreResult({ scanStatus, mode: "deep" }), null);
  }
  assert.equal(scoreResult({ scanStatus: "complete", mode: "fast" }), null);
});

test("controlled browser visits exclude scanner reads and handle blocked pages", async () => {
  const server = createServer((req, res) => {
    if (req.url === "/frame") {
      res.writeHead(200, { "content-type": "text/html", "set-cookie": "third=secret; Path=/; SameSite=None; Secure; Partitioned" });
      return res.end("frame");
    }
    if (req.url === "/embedded") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end('<iframe src="http://localhost:' + server.address().port + '/frame"></iframe>');
    }
    if (req.url === "/blocked") {
      res.writeHead(403, { "content-type": "text/html" });
      return res.end("<title>Access denied</title>");
    }
    res.writeHead(200, { "content-type": "text/html", "set-cookie": "example=secret; Path=/" });
    if (req.url === "/probe") return res.end("<title>Probe</title><script>void navigator.platform; void screen.width;</script>");
    res.end('<title>Clean</title><input name="hotel"><input name="scorecard"><input type="hidden" name="phone"><input type="email">');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  try {
    const clean = await deepScan(base);
    assert.equal(clean.scanStatus, "complete");
    assert.deepEqual(clean.fingerprinting, []);
    assert.deepEqual(clean.dataFromYou.map((f) => f.label), ["Email address"]);
    assert.equal(clean.cookies.length, 1);
    assert.equal("value" in clean.cookies[0], false);
    const probe = await deepScan(base + "/probe");
    assert.ok(probe.fingerprinting.includes("OS platform"));
    assert.ok(probe.fingerprinting.includes("Screen resolution"));
    const embedded = await deepScan(base + "/embedded");
    assert.ok(embedded.cookies.some((c) => c.name === "third" && c.thirdParty));
    const blocked = await deepScan(base + "/blocked");
    assert.equal(blocked.scanStatus, "blocked");
    assert.equal(blocked.privacyScore, null);
    assert.deepEqual(blocked.knownTrackers, []);
    const fast = await scanUrl(base + "/blocked");
    assert.equal(fast.scanStatus, "blocked");
    assert.equal(fast.privacyScore, null);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
