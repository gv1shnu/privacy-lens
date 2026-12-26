import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../server.js";
import { createQueue } from "../queue.js";

const settle = () => new Promise((r) => setTimeout(r, 5));
/** Work that finishes only when told to. */
function job(log, name) {
  let finish, fail;
  const done = new Promise((res, rej) => { finish = res; fail = rej; });
  return { work: () => { log.push(name); return done; }, finish, fail };
}

test("scans run in order, one per slot, and say how many are ahead", async () => {
  const log = [];
  const q = createQueue({ slots: 1 });
  const [a, b, c] = ["a", "b", "c"].map((n) => job(log, n));
  const ids = [q.add("a", "a", a.work), q.add("b", "b", b.work), q.add("c", "c", c.work)].map((s) => s.id);
  assert.deepEqual(ids.map((id) => q.get(id).state), ["scanning", "waiting", "waiting"]);
  assert.deepEqual([q.get(ids[1]).ahead, q.get(ids[2]).ahead], [1, 2]);
  a.finish("A"); await settle();
  assert.deepEqual([q.get(ids[0]).state, q.get(ids[0]).result, q.get(ids[1]).state, q.get(ids[2]).ahead], ["done", "A", "scanning", 1]);
  b.fail(Object.assign(new Error("broken"), { code: "x" })); await settle();
  assert.deepEqual([q.get(ids[1]).state, q.get(ids[1]).error, q.get(ids[1]).errorCode], ["failed", "broken", "x"]);
  assert.equal(q.get(ids[2]).state, "scanning");
  assert.deepEqual(log, ["a", "b", "c"]);
});
test("the same pending scan is shared, a finished one is run again", async () => {
  const log = [];
  const q = createQueue({ slots: 1 });
  const first = job(log, "first");
  const one = q.add("k", "k", first.work);
  assert.equal(q.add("k", "k", () => assert.fail("must not run")).id, one.id);
  first.finish(1); await settle();
  assert.notEqual(q.add("k", "k", job(log, "second").work).id, one.id);
  assert.deepEqual(log, ["first", "second"]);
});
test("a full queue refuses, and a direct scan does not jump it", async () => {
  const q = createQueue({ slots: 1, maxWaiting: 1 });
  const a = job([], "a"), b = job([], "b");
  q.add("a", "a", a.work);
  q.add("b", "b", b.work);
  assert.equal(q.add("c", "c", () => {}), null);
  assert.equal(q.runNow(() => assert.fail("must not run")), null);
  a.finish(); await settle(); b.finish(); await settle();
  assert.equal(await q.runNow(() => 7), 7);
  await assert.rejects(q.runNow(() => { throw new Error("no"); }), /no/);
  assert.equal(await q.runNow(() => 8), 8);
});
test("abandoned scans are skipped and old results are dropped", async () => {
  let time = 0;
  const log = [];
  const q = createQueue({ slots: 1, now: () => time });
  const a = job(log, "a");
  const first = q.add("a", "a", a.work);
  const left = q.add("b", "b", job(log, "b").work);
  const kept = q.add("c", "c", job(log, "c").work);
  time = 60_000; q.get(kept.id);
  time = 120_000; a.finish("A"); await settle();
  assert.equal(q.get(left.id), null);
  assert.equal(q.get(kept.id).state, "scanning");
  assert.deepEqual(log, ["a", "c"]);
  time += 29 * 60_000; assert.equal(q.get(first.id).result, "A");
  time += 2 * 60_000; assert.equal(q.get(first.id), null);
});
test("only the newest results are kept", async () => {
  const q = createQueue({ slots: 1, maxKept: 2 });
  const ids = [];
  for (const k of ["a", "b", "c"]) { ids.push(q.add(k, k, async () => k).id); await settle(); }
  assert.deepEqual(ids.map((id) => q.get(id)?.result), [undefined, "b", "c"]);
});

async function withApp(options, fn) {
  const server = createApp({ check: async () => {}, ...options }).listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const read = async (res) => ({ status: res.status, body: await res.json() });
  const post = async (body) => read(await fetch(`${base}/api/scans`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
  const get = async (path) => read(await fetch(base + path));
  try { await fn({ post, get }); } finally { server.closeAllConnections(); server.close(); }
}
const page = { scanStatus: "complete", knownTrackers: [], privacyScore: 100 };

test("many visitors at once all get their own result", async () => {
  let running = 0, most = 0;
  const deep = async (url) => {
    most = Math.max(most, ++running);
    await settle();
    running--;
    return { ...page, domain: new URL(url).hostname };
  };
  await withApp({ deep, queueOptions: { slots: 1 } }, async ({ post, get }) => {
    const names = Array.from({ length: 25 }, (_, i) => `site${i}.example`);
    const sent = await Promise.all(names.map((url) => post({ url })));
    assert.ok(sent.every((s) => s.status === 202));
    await new Promise((r) => setTimeout(r, 500));
    const got = await Promise.all(sent.map((s) => get(`/api/scans/${s.body.scan.id}`)));
    assert.deepEqual(got.map((g) => g.body.scan.result?.domain), names);
    assert.equal(most, 1);
  });
});
test("the queue checks its input before anything waits", async () => {
  await withApp({ check: undefined, deep: async () => assert.fail("must not run") }, async ({ post, get }) => {
    for (const body of [{}, { url: 5 }, { url: ["a.com"] }, { url: "http://127.0.0.1" }, { url: "http://169.254.169.254/" }, { url: "file:///etc/passwd" }, { url: "example.com", browser: "chrome" }, { url: "example.com", browser: ["firefox"] }]) {
      assert.equal((await post(body)).status, 400, JSON.stringify(body));
    }
    assert.equal((await get("/api/scans/nothing")).status, 404);
  });
});
