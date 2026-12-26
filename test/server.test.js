import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../server.js";
import { memoryLimit } from "../browsers/memory.js";
import { GuardError } from "../security/netguard.js";

async function withApp(options, fn) {
  const server = createApp({ check: async () => {}, ...options }).listen(0);
  await new Promise((r) => server.once("listening", r));
  const get = async (path) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`);
    return { status: res.status, body: await res.json() };
  };
  try { await fn(get); } finally { server.closeAllConnections(); server.close(); }
}
const page = { domain: "example.com", scanStatus: "complete", knownTrackers: [], privacyScore: 100 };

test("the original routes still choose the deep and the static scan", async () => {
  await withApp({ deep: async () => ({ ...page, mode: "deep" }), fast: async () => ({ ...page, mode: "fast" }) }, async (get) => {
    assert.equal((await get("/api/scan?url=example.com")).body.result.mode, "deep");
    assert.equal((await get("/api/scan?url=example.com&mode=fast")).body.result.mode, "fast");
  });
});
test("only listed browsers are accepted", async () => {
  await withApp({ visit: async () => assert.fail("must not run") }, async (get) => {
    for (const bad of ["chrome", "../../bin/sh", "CHROMIUM", ""]) {
      assert.equal((await get(`/api/scan?url=example.com&browser=${encodeURIComponent(bad)}`)).status, 400);
    }
    assert.equal((await get("/api/scan?url=example.com&browser=chromium&browser=firefox")).status, 400);
  });
});
test("a blocked visit has a reason, no score and no findings", async () => {
  const visit = async () => ({ requestedUrl: "https://example.com/", domain: "example.com", scanStatus: "blocked", errorCode: "access_denied", network: null, cookies: null, forms: null, signals: null, privacyScore: null });
  await withApp({ visit }, async (get) => {
    const { body } = await get("/api/scan?url=example.com&browser=firefox");
    const r = body.result;
    assert.deepEqual([r.privacyScore, r.knownTrackers, r.otherThirdParty, r.cookies, r.dataFromYou, r.fingerprinting], [null, null, null, null, null, null]);
    assert.match(r.statusReason, /403/);
  });
});
test("a browser crash falls back to a labelled static scan, a refused address does not", async () => {
  await withApp({ deep: async () => { throw new Error("crash"); }, fast: async () => ({ ...page, scanStatus: "partial" }) }, async (get) => {
    assert.match((await get("/api/scan?url=example.com")).body.result.degraded, /static scan/);
  });
  await withApp({ deep: async () => { throw new GuardError("prohibited_address", "no"); }, fast: async () => assert.fail("must not run") }, async (get) => {
    const { status, body } = await get("/api/scan?url=example.com");
    assert.deepEqual([status, body.errorCode], [400, "prohibited_address"]);
  });
});
test("a page with almost no text is uncertain, not clean", async () => {
  for (const [pageTextLength, status, score] of [[13, "partial", null], [130, "complete", 100], [null, "complete", 100]]) {
    await withApp({ deep: async () => ({ ...page, pageTextLength }) }, async (get) => {
      const r = (await get("/api/scan?url=example.com")).body.result;
      assert.deepEqual([r.scanStatus, r.privacyScore], [status, score]);
      if (score === null) assert.match(r.statusReason, /almost no text/);
    });
  }
});
test("a page that is too heavy falls back to a static scan that says so", async () => {
  const deep = async () => { throw Object.assign(new Error("x"), { code: "memory_limit" }); };
  await withApp({ deep, fast: async () => ({ ...page, scanStatus: "partial" }) }, async (get) => {
    assert.match((await get("/api/scan?url=example.com")).body.result.degraded, /too heavy/);
  });
});
test("the memory limit follows the host", () => {
  assert.equal(memoryLimit({ SCAN_MEMORY_LIMIT_MB: "300" }, ""), 300);
  assert.equal(memoryLimit({}, String(512 * 1024 * 1024)), 420);
  assert.equal(memoryLimit({}, "max\n"), Infinity);
  assert.equal(memoryLimit({ RENDER: "true" }, "max"), 420);
});
test("private addresses are refused before any scan", async () => {
  await withApp({ check: undefined, deep: async () => assert.fail("must not run") }, async (get) => {
    for (const url of ["http://127.0.0.1", "http://[::1]/", "http://169.254.169.254/latest", "http://10.0.0.1", "file:///etc/passwd", "http://2130706433/"]) {
      assert.equal((await get(`/api/scan?url=${encodeURIComponent(url)}`)).status, 400, url);
    }
  });
});
test("too many scans at once are refused", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  await withApp({ deep: async () => { await gate; return { ...page }; } }, async (get) => {
    const running = [get("/api/scan?url=example.com"), get("/api/scan?url=example.com")];
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((await get("/api/scan?url=example.com")).status, 429);
    release();
    await Promise.all(running);
    assert.equal((await get("/api/scan?url=example.com")).status, 200);
  });
});
