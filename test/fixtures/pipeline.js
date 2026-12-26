// Shared pieces for the pipeline tests: a database, a small config and a fake visit.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../pipeline/config.js";
import { openDatabase } from "../../pipeline/db.js";
import { SCANNER_VERSION, SCORE_VERSION } from "../../version.js";
import { RULE_VERSION } from "../../collectors/network.js";

/** In-memory by default. TEST_DATABASE_URL runs the same tests on a real server. */
export async function testDatabase() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) return openDatabase({ url: "", dir: "memory://" });
  const db = await openDatabase({ url });
  await db.query("truncate sites, runs, selections, queue, scans, tracker_observations, browser_signals, cookie_observations, form_observations, publications, published_scans restart identity cascade");
  return db;
}

export function testConfig(changes = {}) {
  const config = loadConfig({});
  config.discovery.bands = [{ name: "1-10", from: 1, to: 10, count: 2 }, { name: "11-100", from: 11, to: 100, count: 2 }];
  config.discovery.nameCheck.enabled = false;
  config.reference.sites = ["example.com"];
  config.collection.delayBetweenVisitsMs = 0;
  config.kaggle = { ...config.kaggle, owner: "someone", statusPollMs: 0, statusPolls: 3 };
  return Object.assign(config, changes);
}

export const tempDir = () => join(mkdtempSync(join(tmpdir(), "pl-export-")), "kaggle");

export const ranking = (count = 100) => ({
  listId: "TEST1", retrievedAt: new Date("2026-01-01T00:00:00Z"), sha256: "0".repeat(64),
  entries: Array.from({ length: count }, (_, i) => ({ rank: i + 1, domain: `site${i + 1}.com` })),
});

/** A finished visit with one tracker, one cookie, one signal and one form field. */
export function fakeVisit(url, { browser, status = "complete", errorCode = null, at = new Date() } = {}) {
  const domain = new URL(url).hostname;
  const measured = status === "complete" || status === "partial";
  return {
    scannerVersion: SCANNER_VERSION, ruleVersion: RULE_VERSION, scoreVersion: SCORE_VERSION, browser, browserVersion: "1.0", cookiePolicy: "test policy",
    requestedUrl: `${url}?token=abc`, domain, finalUrl: `${url}?session=abc`, finalDomain: domain, scannedAt: at.toISOString(),
    scanStatus: status, errorCode, httpStatus: status === "complete" ? 200 : status === "blocked" ? 403 : null, consentState: "not_interacted",
    network: measured ? {
      observations: [{ provider: "Google", category: "analytics", observedHost: "www.google-analytics.com", matchedRule: "google-analytics.com", ruleVersion: RULE_VERSION, evidenceType: "network_response", typicalPurpose: "x" }],
      otherThirdPartyHosts: ["cdn.example.net"],
    } : null,
    cookies: measured ? [{ name: "sid-SECRETNAME", domain, thirdParty: false, persistent: true, secure: true, httpOnly: true, sameSite: "None" }] : null,
    signals: measured ? [{ type: "platform_read", evidenceSource: "main_frame", callerHost: null }] : null,
    unsupportedSignals: measured ? [] : null,
    forms: measured ? [{ label: "Email address", evidenceSource: "main_frame" }] : null,
    textLength: measured ? 500 : null, environment: null, collectionErrors: [], privacyScore: status === "complete" ? 95 : null, durationMs: 10,
  };
}
export const visitWith = (choose = () => ({})) => async (url, { browser }) => fakeVisit(url, { browser, ...choose(new URL(url).hostname, browser) });

/** No robots.txt and no DNS: everything is allowed, nothing touches the network. */
export const offline = {
  visitOptions: { guardOptions: { lookup: async () => [{ address: "93.184.215.14" }] } },
  fetchOptions: { lookup: async () => [] },
};

/** Stands in for the Kaggle CLI and remembers what was uploaded. */
export function fakeKaggle({ exists = false, version = 0 } = {}) {
  const state = { exists, version, uploads: [], calls: [], failNext: null, dieAfterUpload: false, isPrivate: true, details: [] };
  const run = async (args) => {
    state.calls.push(args);
    if (args[1] === "status") {
      if (!state.exists) throw new Error("403 Client Error: Forbidden");
      return JSON.stringify({ status: "ready", current_version_number: state.version });
    }
    if (args[1] === "metadata") {
      const folder = args[args.indexOf("-p") + 1], file = join(folder, "dataset-metadata.json");
      if (!args.includes("--update")) return writeFileSync(file, JSON.stringify({ info: { datasetId: 1, licenses: [{ name: "Licence, in full" }], ...(state.isPrivate ? { isPrivate: true } : {}) } }));
      const sent = JSON.parse(readFileSync(file, "utf8"));
      state.isPrivate = sent.isPrivate || false; // what the real program does
      state.details.push({ ...sent, cover: existsSync(join(folder, "dataset-cover-image.png")) });
      return "ok";
    }
    if (state.failNext) { const m = state.failNext; state.failNext = null; throw new Error(m); }
    state.exists = true;
    state.version++;
    state.uploads.push(args);
    if (state.dieAfterUpload) { state.dieAfterUpload = false; throw new Error("connection reset"); }
    return "ok";
  };
  return { state, run };
}
