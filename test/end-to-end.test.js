// The whole flow with real browsers and local pages: queue, visit, store, export, validate.
import test from "node:test";
import assert from "node:assert/strict";
import { installedBrowsers } from "../browsers/index.js";
import { enqueueManual } from "../pipeline/discovery.js";
import { collect } from "../pipeline/collect.js";
import { exportDataset } from "../pipeline/export.js";
import { validateDataset } from "../pipeline/validate.js";
import { startFixture } from "./fixtures/site.js";
import { tempDir, testConfig, testDatabase } from "./fixtures/pipeline.js";

const browsers = installedBrowsers();
test("real visits become a valid dataset", { skip: !browsers.length && "no browser installed", timeout: 180000 }, async () => {
  const site = await startFixture();
  const db = await testDatabase();
  try {
    const config = testConfig({ browsers });
    config.visit.observationMs = 400;
    await enqueueManual(db, config, ["open.com", "private.com", "missing.com"]);
    const totals = await collect(db, config, {
      visitOptions: { guardOptions: site.guardOptions, contextOptions: site.contextOptions },
      fetchOptions: { ...site.guardOptions, rejectUnauthorized: false },
    });
    assert.deepEqual([totals.complete, totals.failed, totals.robotsSkipped], [browsers.length, browsers.length, 1]);
    assert.ok(!site.hits.includes("private.com/")); // robots.txt said no
    const scans = await db.query("select * from scans where domain = 'open.com'");
    assert.deepEqual(new Set(scans.map((s) => s.browser)), new Set(browsers));
    assert.ok(scans.every((s) => s.known_tracker_count === 1 && s.privacy_score === 95 && s.browser_version));
    const dir = tempDir();
    await exportDataset(db, config, dir);
    assert.deepEqual((await validateDataset(db, config, dir)).blockers, []);
  } finally {
    await db.close();
    await site.close();
  }
});
