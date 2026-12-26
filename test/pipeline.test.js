import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strToU8, zipSync } from "fflate";
import { createNameCheck, excludeSite, fetchTrancoList, isExcluded, normalizeDomain, sampleBands, selectSites } from "../pipeline/discovery.js";
import { checkRobots, collect, findOrigin } from "../pipeline/collect.js";
import { exportDataset } from "../pipeline/export.js";
import { validateDataset } from "../pipeline/validate.js";
import { kaggleCli, publishDataset, releaseDataset, scrub, updateDetails } from "../pipeline/publish.js";
import { runPipeline } from "../pipeline/cli.js";
import { openDatabase } from "../pipeline/db.js";
import { addDays } from "../pipeline/ids.js";
import { parseCsv, toCsv } from "../pipeline/csv.js";
import { redactHost, redactUrl } from "../pipeline/redact.js";
import { browserEnv } from "../browsers/env.js";
import { fakeKaggle, fakeVisit, offline, ranking, tempDir, testConfig, testDatabase, visitWith } from "./fixtures/pipeline.js";

const LIVE = { PUBLISH_ENABLED: "true", KAGGLE_API_TOKEN: "KGAT_testtokentesttoken" };
const count = async (db, table) => (await db.query(`select count(*)::int as n from ${table}`))[0].n;
const withDb = (fn) => async () => { const db = await testDatabase(); try { await fn(db); } finally { await db.close(); } };
const checks = (list) => list.map((x) => x.check).sort();

// One day of the pipeline with fake visits.
async function oneDay(db, config, { now = new Date(), visit = visitWith(), dir = tempDir(), kaggle = fakeKaggle(), publish = false, create = false, env = LIVE } = {}) {
  const timed = async (url, o) => ({ ...(await visit(url, o)), scannedAt: now.toISOString() });
  const details = await runPipeline(db, config, {
    publish, create, dir, env, kaggle: kaggle.run,
    selectOptions: { now, fetchList: async () => ranking() },
    collectOptions: { ...offline, visit: timed, now: () => now, log: () => {} },
  });
  return { details, dir, kaggle };
}

test("domains are normalized and anything that is not one website is dropped", () => {
  assert.equal(normalizeDomain(" Example.CO.in. "), "example.co.in");
  for (const bad of ["www.example.com", "10.0.0.1", "co.in", "localhost", "", "exa mple.com", "internal.lan"]) assert.equal(normalizeDomain(bad), null, bad);
});
test("exclusions cover subdomains and suffixes at label boundaries", () => {
  assert.ok(isExcluded("example.com", ["example.com"]));
  assert.ok(isExcluded("army.mil", [".mil"]));
  assert.ok(!isExcluded("notexample.com", ["example.com"]));
});
test("the sample is stratified, repeatable and depends on the seed", async () => {
  const bands = [{ name: "a", from: 1, to: 50, count: 5 }, { name: "b", from: 51, to: 100, count: 5 }];
  const pick = async (seed) => sampleBands(ranking().entries, { bands, seed, isEligible: () => true });
  const x = await pick("x");
  assert.deepEqual(await pick("x"), x);
  assert.notDeepEqual(await pick("y"), x);
  assert.equal(x.filter((p) => p.rank <= 50).length, 5);
  assert.equal(x.length, 10);
});
test("the Tranco list is read from its documented addresses", async () => {
  const asked = [];
  const list = await fetchTrancoList(async (url) => {
    asked.push(url);
    return { status: 200, body: url.endsWith("-id") ? Buffer.from("ABC12\n") : Buffer.from(zipSync({ "top-1m.csv": strToU8("1,example.com\r\n2,example.org\r\n") })) };
  });
  assert.deepEqual(asked, ["https://tranco-list.eu/top-1m-id", "https://tranco-list.eu/download_daily/ABC12"]);
  assert.deepEqual([list.listId, list.entries], ["ABC12", [{ rank: 1, domain: "example.com" }, { rank: 2, domain: "example.org" }]]);
});
test("addresses and hosts are redacted, ordinary hosts are not", () => {
  assert.equal(redactUrl("https://user:pw@example.com/a/b?token=1#x"), "https://example.com/");
  assert.equal(redactHost("a1b2c3d4e5f6a7b8c9d0.track.example.com"), "redacted.track.example.com");
  assert.equal(redactHost("www.google-analytics.com"), "www.google-analytics.com");
});
test("CSV survives quotes, commas, line breaks and nulls", () => {
  const { rows } = parseCsv(toCsv(["a", "b", "c"], [{ a: 'x"y', b: "1,2\n3", c: null }, { a: "", b: 0, c: false }]));
  assert.deepEqual(rows, [['x"y', "1,2\n3", null], ["", "0", "false"]]);
});
test("a CI runner refuses to keep history on its own disk", async () => {
  await assert.rejects(openDatabase({ url: "", env: { CI: "true" } }), /DATABASE_URL/);
});

test("selecting twice in a day changes nothing", withDb(async (db) => {
  const config = testConfig(), now = new Date();
  const fetchList = async () => ranking();
  const first = await selectSites(db, config, { now, fetchList });
  assert.deepEqual([first.discovered, first.reference], [4, 1]);
  const queued = await count(db, "queue");
  const again = await selectSites(db, config, { now, fetchList });
  assert.ok(again.alreadySelected);
  assert.equal(await count(db, "queue"), queued);
  assert.equal(queued, 10); // five sites, two browsers
  const [site] = await db.query("select * from sites where source = 'tranco' limit 1");
  assert.ok(site.source_list_id === "TEST1" && site.source_rank && site.rank_band);
}));
test("names without a website and filtered sites are replaced by the next in the draw", withDb(async (db) => {
  const records = { "example.com": ["93.184.215.14"], "test.example": ["0.0.0.0"] };
  for (let i = 1; i <= 100; i++) if (i % 3) records[i % 2 ? `site${i}.com` : `www.site${i}.com`] = [i % 5 ? "93.184.215.14" : "0.0.0.0"];
  const resolver = { setServers() {}, resolve4: async (h) => { if (!records[h]) throw new Error("ENOTFOUND"); return records[h]; } };
  const settings = { enabled: true, servers: ["192.0.2.1"], testDomain: "test.example" };
  const config = testConfig();
  config.discovery.nameCheck = settings;
  const options = { fetchList: async () => ranking(), nameCheck: (s) => createNameCheck(s, resolver) };
  const s = await selectSites(db, config, options);
  assert.equal(s.discovered, 4);
  for (const { source_rank: r } of await db.query("select source_rank from sites where source = 'tranco'")) assert.ok(r % 3 && r % 5, String(r));
  await assert.rejects(createNameCheck({ ...settings, testDomain: "example.com" }, resolver), /not filtering/);
  await assert.rejects(createNameCheck(settings, { ...resolver, resolve4: async () => { throw new Error("ETIMEOUT"); } }), /cannot be reached/);
}));
test("a ranking outage is reported and does not stop revisits", withDb(async (db) => {
  const s = await selectSites(db, testConfig(), { fetchList: async () => { throw new Error("offline"); } });
  assert.deepEqual([s.discoveryError, s.discovered, s.reference], ["offline", 0, 1]);
  assert.equal(await count(db, "selections"), 0);
}));
test("repeated scheduled runs add visits and keep the old ones", withDb(async (db) => {
  const config = testConfig(), start = new Date(Date.now() - 40 * 86400000);
  await oneDay(db, config, { now: start });
  const before = await db.query("select * from scans order by scan_id");
  assert.equal(before.length, 10);
  await oneDay(db, config, { now: start }); // the same day again
  assert.equal(await count(db, "scans"), 10);
  const { details } = await oneDay(db, config, { now: addDays(start, 31) });
  assert.deepEqual([details.selection.discovered, details.selection.revisited, details.selection.reference], [4, 4, 1]);
  assert.equal(await count(db, "scans"), 28);
  const kept = await db.query("select * from scans where scan_id = any($1) order by scan_id", [before.map((s) => s.scan_id)]);
  assert.deepEqual(kept, before);
}));
test("a job that dies is picked up without duplicate records", withDb(async (db) => {
  const config = testConfig();
  await selectSites(db, config, { fetchList: async () => ranking() });
  let visits = 0;
  await assert.rejects(collect(db, config, { ...offline, visit: async (url, o) => { if (++visits > 4) throw new Error("killed"); return fakeVisit(url, o); } }), /killed/);
  await collect(db, config, { ...offline, visit: visitWith() });
  assert.equal(await count(db, "scans"), 10);
  assert.equal(await count(db, "tracker_observations"), 10);
  assert.equal((await db.query("select distinct status from queue"))[0].status, "done");
}));
test("blocked sites are not retried and are retired", withDb(async (db) => {
  const config = testConfig();
  config.discovery.enabled = false;
  let visits = 0;
  const visit = async (url, o) => { visits++; return fakeVisit(url, { ...o, status: "blocked", errorCode: "access_denied" }); };
  const now = new Date(Date.now() - 200 * 86400000);
  await oneDay(db, config, { now, visit });
  assert.equal(visits, 2); // one per browser, no second attempt
  let [site] = await db.query("select * from sites");
  assert.equal(site.eligibility_status, "cooldown");
  await oneDay(db, config, { now: addDays(now, 30), visit });
  assert.equal(visits, 2);
  await oneDay(db, config, { now: addDays(now, 91), visit });
  [site] = await db.query("select * from sites");
  assert.deepEqual([visits, site.eligibility_status, site.next_scan_at], [4, "retired_blocked", null]);
}));
test("a passing failure is retried once, and the attempts are recorded", withDb(async (db) => {
  const config = testConfig({ browsers: ["chromium"] });
  config.discovery.enabled = false;
  let n = 0;
  const visit = async (url, o) => fakeVisit(url, ++n === 1 ? { ...o, status: "failed", errorCode: "browser_error" } : o);
  await oneDay(db, config, { visit });
  const [scan] = await db.query("select * from scans");
  assert.deepEqual([scan.scan_status, scan.attempt_count], ["complete", 2]);
}));
test("an excluded site leaves the queue and is never selected again", withDb(async (db) => {
  const config = testConfig(), now = new Date();
  await selectSites(db, config, { now, fetchList: async () => ranking() });
  await excludeSite(db, "example.com");
  const seen = new Set();
  await collect(db, config, { ...offline, visit: visitWith((d) => { seen.add(d); return {}; }) });
  assert.ok(!seen.has("example.com") && seen.size === 4);
  assert.equal((await selectSites(db, config, { now: addDays(now, 10), fetchList: async () => ranking() })).reference, 0);
  const dir = tempDir();
  await exportDataset(db, config, dir);
  assert.ok(!readFileSync(join(dir, "sites.csv"), "utf8").includes("example.com")); // the request stays private
}));
test("robots.txt is respected and a broken server is left alone", async () => {
  const { startFixture } = await import("./fixtures/site.js");
  const site = await startFixture();
  try {
    const options = { ...site.guardOptions, rejectUnauthorized: false };
    assert.equal(await checkRobots("https://private.com", "PrivacyLens", options), "disallowed");
    assert.equal(await checkRobots("https://open.com", "PrivacyLens", options), "allowed");
    assert.equal((await findOrigin("open.com", "PrivacyLens", options)).origin, "https://open.com");
    assert.equal((await findOrigin("apexdown.com", "PrivacyLens", options)).origin, "https://www.apexdown.com");
    assert.equal((await findOrigin("onlyhttp.com", "PrivacyLens", { ...options, lookup: async () => [{ address: "93.184.215.98" }] })).origin, "http://onlyhttp.com");
    assert.deepEqual(await findOrigin("missing.com", "PrivacyLens", options), { origin: "https://missing.com", robots: "allowed" });
  } finally { await site.close(); }
});

test("a good export passes and holds no cookie names, tokens or unmeasured zeros", withDb(async (db) => {
  const config = testConfig();
  const visit = visitWith((d, b) => (d === "example.com" && b === "firefox" ? { status: "blocked", errorCode: "access_denied" } : {}));
  const { dir, details } = await oneDay(db, config, { visit });
  assert.deepEqual(details.validation.blockers, []);
  for (const file of ["website_scans.csv", "cookie_observations.csv", "sites.csv"]) assert.doesNotMatch(readFileSync(join(dir, file), "utf8"), /SECRETNAME|token=|session=/);
  const { columns, rows } = parseCsv(readFileSync(join(dir, "website_scans.csv"), "utf8"));
  const blocked = Object.fromEntries(columns.map((c, i) => [c, rows.find((r) => r.includes("blocked"))[i]]));
  assert.deepEqual([blocked.cookie_count, blocked.known_tracker_count, blocked.privacy_score, blocked.error_code], [null, null, null, "access_denied"]);
  assert.ok(rows.every((r) => r[columns.indexOf("source_rank")] === null)); // ranks are opt-in
  const meta = JSON.parse(readFileSync(join(dir, "dataset-metadata.json"), "utf8"));
  assert.ok(meta.title.length >= 6 && meta.title.length <= 50 && meta.subtitle.length >= 20 && meta.subtitle.length <= 80);
  assert.equal(meta.id, "someone/website-privacy-observations");
}));

test("the gate stops every kind of damaged export", withDb(async (db) => {
  const config = testConfig();
  const visit = visitWith((d) => (d === "example.com" ? { status: "failed", errorCode: "dns_error" } : {}));
  const { dir } = await oneDay(db, config, { visit });
  const damage = async (file, change, expected) => {
    const path = join(dir, file), original = readFileSync(path, "utf8");
    const { columns, rows } = parseCsv(original);
    const objects = rows.map((r) => Object.fromEntries(columns.map((c, i) => [c, r[i]])));
    const text = change(objects, original) ?? toCsv(columns, objects);
    writeFileSync(path, text);
    const report = await validateDataset(db, config, dir);
    writeFileSync(path, original);
    assert.ok(checks(report.blockers).includes(expected), `${file}: wanted ${expected}, got ${checks(report.blockers)}`);
  };
  const failed = (rows) => rows.find((r) => r.scan_status === "failed");
  const complete = (rows) => rows.find((r) => r.scan_status === "complete");
  const scans = "website_scans.csv";
  await damage(scans, (r) => { r.push({ ...r[0] }); }, "duplicate_id");
  await damage(scans, (r) => { r.push({ ...r[0], scan_id: "scan_" + "0".repeat(20) }); }, "duplicate_visit");
  await damage(scans, (r) => { failed(r).privacy_score = "50"; }, "score_without_complete_scan");
  await damage(scans, (r) => { failed(r).cookie_count = "0"; }, "unmeasured_scan_has_values");
  await damage(scans, (r) => { complete(r).cookie_count = "7"; }, "count_mismatch");
  await damage(scans, (r) => { complete(r).cookie_count = null; }, "complete_scan_missing_values");
  await damage(scans, (r) => { complete(r).browser_version = null; }, "browser_details_missing");
  await damage(scans, (r) => { r[0].scan_status = "fine"; }, "schema");
  await damage(scans, (r) => { r[0].scanned_at = "2999-01-01T00:00:00.000Z"; }, "future_timestamp");
  await damage(scans, (r) => { r[0].requested_url_redacted += "?session=1"; }, "sensitive_content");
  await damage(scans, (_r, text) => text.replace("scan_id,", "id,"), "wrong_columns");
  await damage(scans, (r) => { r.pop(); }, "orphan_row");
  await damage("sites.csv", (r) => { r.shift(); }, "orphan_row");
  await damage("tracker_observations.csv", (r) => { r[0].observed_host = "example.net"; }, "unsupported_match");
  await damage("tracker_observations.csv", (r) => { r.shift(); }, "count_mismatch");
  await damage("cookie_observations.csv", (r) => { r[0].cookie_domain = "a1b2c3d4e5f6a7b8c9d0.x.example.com"; }, "identifier_in_host");
  await damage("browser_signals.csv", (r) => { r[0].caller_host = "KGAT_abcdefghijklmnopqrst"; }, "sensitive_content");
  await damage("scan_failures.csv", (r) => { r.pop(); }, "failure_table_mismatch");
  assert.ok((await validateDataset(db, config, dir)).ok);
}));
test("a sudden drop warns or stops, and lost history always stops", withDb(async (db) => {
  const config = testConfig({ browsers: ["chromium"] });
  config.discovery.bands = [{ name: "1-100", from: 1, to: 100, count: 12 }];
  const kaggle = fakeKaggle(), start = new Date(Date.now() - 86400000);
  await oneDay(db, config, { now: start, publish: true, create: true, kaggle });
  const empty = async (url, o) => ({ ...fakeVisit(url, o), network: { observations: [], otherThirdPartyHosts: [] } });
  await assert.rejects(oneDay(db, config, { now: new Date(), visit: empty, publish: true, kaggle }), /Validation failed/);
  assert.equal(kaggle.state.uploads.length, 1); // the last good version stays
  const [run] = await db.query("select * from runs order by run_id desc limit 1");
  assert.equal(run.status, "awaiting_review");
  assert.deepEqual(checks(run.diagnostics.validation.blockers), ["sudden_drop"]);
  const dir = tempDir();
  await db.query("update scans set duration_ms = 999 where scan_id = (select min(scan_id) from published_scans)");
  await exportDataset(db, config, dir);
  assert.ok(checks((await validateDataset(db, config, dir)).blockers).includes("published_scan_changed"));
}));

test("publishing is a dry run unless both switches are on", withDb(async (db) => {
  const config = testConfig(), kaggle = fakeKaggle();
  assert.equal((await oneDay(db, config, { kaggle })).details.publication.status, "dry_run");
  const { details } = await oneDay(db, config, { kaggle, publish: true, env: { KAGGLE_API_TOKEN: "x" } });
  assert.equal(details.publication.status, "dry_run");
  assert.equal(kaggle.state.calls.length, 0);
}));
test("the first upload needs --create, is private, and no new data means no new version", withDb(async (db) => {
  const config = testConfig(), kaggle = fakeKaggle(), dir = tempDir();
  await assert.rejects(oneDay(db, config, { kaggle, publish: true, dir }), /--create/);
  const first = await publishDataset(db, config, { publish: true, create: true, dir, kaggle: kaggle.run, env: LIVE });
  assert.equal(first.status, "created_private");
  assert.ok(!kaggle.state.uploads[0].some((a) => a === "--public" || a === "-u"));
  assert.match(first.notes, /5 new sites, 0 revisited, 10 visits \(10 complete/);
  assert.equal((await publishDataset(db, config, { publish: true, dir, kaggle: kaggle.run, env: LIVE })).status, "no_new_data");
  assert.equal(kaggle.state.uploads.length, 1);
  assert.ok(!JSON.stringify(kaggle.state.calls).includes("KGAT_"));
}));
test("a failed upload keeps the data and the retry sends it once", withDb(async (db) => {
  const config = testConfig(), kaggle = fakeKaggle({ exists: true, version: 3 }), dir = tempDir();
  kaggle.state.failNext = `500 error with ${LIVE.KAGGLE_API_TOKEN}`;
  await assert.rejects(oneDay(db, config, { kaggle, publish: true, dir }), (e) => /upload failed/.test(e.message) && !e.message.includes("KGAT_"));
  assert.equal(await count(db, "published_scans"), 0);
  assert.ok(!JSON.stringify(await db.query("select * from publications")).includes("KGAT_"));
  const retry = await publishDataset(db, config, { publish: true, dir, kaggle: kaggle.run, env: LIVE });
  assert.deepEqual([retry.status, retry.version, kaggle.state.uploads.length], ["published", 4, 1]);
}));
test("an upload that arrived before the job died is not sent twice", withDb(async (db) => {
  const config = testConfig(), kaggle = fakeKaggle({ exists: true, version: 3 }), dir = tempDir();
  kaggle.state.dieAfterUpload = true;
  await assert.rejects(oneDay(db, config, { kaggle, publish: true, dir }), /upload failed/);
  assert.equal((await publishDataset(db, config, { publish: true, dir, kaggle: kaggle.run, env: LIVE })).status, "no_new_data");
  assert.deepEqual([kaggle.state.uploads.length, await count(db, "published_scans")], [1, 10]);
}));
test("making the dataset public needs its own switch and confirmation", async () => {
  const config = testConfig(), kaggle = fakeKaggle();
  await assert.rejects(releaseDataset(config, { kaggle: kaggle.run, env: LIVE, confirm: "someone/website-privacy-observations" }), /KAGGLE_RELEASE_PUBLIC/);
  await assert.rejects(releaseDataset(config, { kaggle: kaggle.run, env: { KAGGLE_RELEASE_PUBLIC: "true" } }), /--confirm/);
  assert.equal(kaggle.state.calls.length, 0);
});
test("page details are sent after an upload and never change who can see the dataset", withDb(async (db) => {
  const config = testConfig(), kaggle = fakeKaggle(), dir = tempDir();
  config.kaggle.owner = "someone";
  await oneDay(db, config, { kaggle, publish: true, create: true, dir });
  const [sent] = kaggle.state.details;
  assert.deepEqual([sent.isPrivate, sent.cover, sent.expectedUpdateFrequency], [true, true, "daily"]);
  assert.deepEqual(sent.licenses, [{ name: "Licence, in full" }]);
  assert.equal(sent.resources.length, 9);
  for (const r of sent.resources) assert.ok(r.description && (r.schema?.fields ?? []).every((f) => f.description), r.path);
  kaggle.state.isPrivate = false;
  assert.equal((await updateDetails(config, { dir, kaggle: kaggle.run, env: LIVE })).visibility, "public");
  assert.deepEqual([kaggle.state.details[1].isPrivate, kaggle.state.details[1].cover], [false, false]);
  await assert.rejects(updateDetails(config, { dir, kaggle: kaggle.run, env: {} }), /PUBLISH_ENABLED/);
  const unclear = (args) => (args.includes("--update") ? kaggle.run(args) : writeFileSync(join(args.at(-1), "dataset-metadata.json"), "{}"));
  await assert.rejects(updateDetails(config, { dir, kaggle: async (a) => unclear(a), env: LIVE }), /did not say/);
  assert.equal(kaggle.state.details.length, 2);
  kaggle.state.isPrivate = true;
  const id = `someone/${config.kaggle.slug}`;
  assert.equal((await releaseDataset(config, { dir, confirm: id, kaggle: kaggle.run, env: { KAGGLE_RELEASE_PUBLIC: "true" } })).status, "public");
  assert.equal(kaggle.state.isPrivate, false);
}));
test("error text is cleaned of credentials", () => {
  const env = { DATABASE_URL: "postgres://u:p@h/db", KAGGLE_API_TOKEN: "secret-token" };
  assert.equal(scrub("a postgres://u:p@h/db b secret-token c KGAT_zzz", env), "a [hidden] b [hidden] c [hidden]");
});
test("browsers start without the job's credentials", () => {
  const env = browserEnv({ PATH: "/bin", HOME: "/h", DATABASE_URL: "x", KAGGLE_API_TOKEN: "x", KAGGLE_OWNER: "x", PGPASSWORD: "x", ACTIONS_RUNTIME_TOKEN: "x" });
  assert.deepEqual(env, { PATH: "/bin", HOME: "/h" });
});
test("a Kaggle error is noticed even when the program exits normally", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pl-cli-"));
  const program = (body) => { const p = join(dir, `k${Math.random()}`); writeFileSync(p, `#!/bin/sh\n${body}\n`); chmodSync(p, 0o755); return { PATH: process.env.PATH, KAGGLE_CLI: p, KAGGLE_API_TOKEN: "private-value" }; };
  assert.equal(await kaggleCli(["datasets", "a b;c"], program('printf "%s" "$2"')), "a b;c"); // arguments never reach a shell
  await assert.rejects(kaggleCli([], program('echo "Dataset version creation error: See previous output"')), /creation error/);
  await assert.rejects(kaggleCli([], program('echo "bad private-value" >&2; exit 1')), (e) => e.message === "bad [hidden]");
  await assert.rejects(kaggleCli([], program('echo "The following are not valid tags: x"')), (e) => e.invalidTagsOnly);
});
