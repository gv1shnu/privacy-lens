import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { BROWSERS } from "../browsers/index.js";
import { visitSite, toWebResult } from "../visit.js";
import { SCANNER_VERSION } from "../version.js";
import { loadConfig } from "./config.js";
import { openDatabase } from "./db.js";
import { selectSites, enqueueManual, excludeSite } from "./discovery.js";
import { collect } from "./collect.js";
import { EXPORT_DIR, exportDataset } from "./export.js";
import { validateDataset } from "./validate.js";
import { publishDataset, releaseDataset, scrub, updateDetails } from "./publish.js";

const HELP = `Usage: npm run pipeline -- <command> [options]

  visit <url> [--browser firefox]   Visit one site and print the result. Stores nothing.
  compare <url>                     Visit one site in every configured browser.
  batch <domain...>                 Store a small batch, export and validate it. Never publishes.
  discover                          Fill today's queue.
  scan                              Visit everything in the queue.
  export                            Write exports/kaggle.
  validate                          Check exports/kaggle.
  publish [--publish] [--create]    Upload to Kaggle. A dry run unless --publish is given
                                    and PUBLISH_ENABLED=true. --create makes a private dataset.
  details                           Update the text, column descriptions and cover image on
                                    Kaggle. Needs PUBLISH_ENABLED=true. Uploads no data.
  run [--publish] [--create]        discover, scan, export, validate and publish.
  exclude <domain>                  Never visit a site again.
  status                            Show the queue and recent runs.
  release --confirm OWNER/SLUG      Make the Kaggle dataset public.

  --db <dir>        Local database folder, when DATABASE_URL is not set.
  --minutes <n>     Stop starting visits after n minutes (default 60).`;

const print = (value) => console.log(typeof value === "string" ? value : JSON.stringify(value, null, 2));
const log = (line) => console.error(line);
// CI logs can be public while the dataset is still private, so sites are not named there.
const logVisit = (line) => { if (!process.env.CI) log(line); };

function saveReport(report, dir = EXPORT_DIR) {
  const path = join(dirname(dir), "validation.json");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(report, null, 2) + "\n");
}

async function exportAndValidate(db, config, dir = EXPORT_DIR) {
  const { rows } = await exportDataset(db, config, dir);
  const report = await validateDataset(db, config, dir);
  saveReport(report, dir);
  for (const w of report.warnings) log(`Warning: ${w.check} (${w.count}) ${w.examples[0]}`);
  for (const b of report.blockers) log(`Blocked: ${b.check} (${b.count}) ${b.examples[0]}`);
  return { rows, report };
}

/** The daily job. Each run leaves a row in `runs`, including when it fails. */
export async function runPipeline(db, config, { publish, create, minutes = 60, dir = EXPORT_DIR, collectOptions = {}, selectOptions = {}, kaggle, env = process.env } = {}) {
  await db.query("update runs set status = 'failed', finished_at = now() where status = 'running'");
  const [{ run_id: runId }] = await db.query("insert into runs (scanner_version, config) values ($1, $2) returning run_id", [SCANNER_VERSION, JSON.stringify(config)]);
  const details = {};
  const finish = (status) => db.query("update runs set status = $2, finished_at = now(), diagnostics = $3 where run_id = $1", [runId, status, JSON.stringify(details)]);
  try {
    details.selection = await selectSites(db, config, selectOptions);
    if (details.selection.discoveryError) log(`Warning: no new sites today. ${details.selection.discoveryError}`);
    details.collection = await collect(db, config, { log: logVisit, deadline: Date.now() + minutes * 60000, ...collectOptions });
    const { rows, report } = await exportAndValidate(db, config, dir);
    details.rows = rows;
    details.validation = report;
    if (!report.ok) {
      await finish("awaiting_review");
      throw Object.assign(new Error("Validation failed. Nothing was published, and the last good version stays on Kaggle."), { recorded: true });
    }
    details.publication = await publishDataset(db, config, { publish, create, dir, log, env, ...(kaggle ? { kaggle } : {}) });
    // Collection still succeeded, but a failed ranking download should be noticed.
    await finish(/published|created/.test(details.publication.status) ? "published" : "collected");
    return details;
  } catch (err) {
    if (!err.recorded) {
      details.error = scrub(err.message, env);
      await finish("failed");
    }
    throw err;
  }
}

async function main() {
  const { values, positionals: [command, ...args] } = parseArgs({
    allowPositionals: true,
    options: {
      browser: { type: "string" }, db: { type: "string" }, minutes: { type: "string" }, confirm: { type: "string" },
      publish: { type: "boolean" }, create: { type: "boolean" }, help: { type: "boolean" },
    },
  });
  if (!command || values.help) return print(HELP);
  const config = loadConfig();
  const need = () => { if (!args.length) throw new Error(`${command} needs a website.\n\n${HELP}`); };

  if (command === "visit") {
    need();
    if (values.browser && !BROWSERS.includes(values.browser)) throw new Error(`Unknown browser. Use one of: ${BROWSERS.join(", ")}`);
    return print(toWebResult(await visitSite(args[0], { ...config.visit, browser: values.browser || config.browsers[0] })));
  }
  if (command === "compare") {
    need();
    const rows = [];
    for (const browser of values.browser?.split(",") || BROWSERS) {
      if (!BROWSERS.includes(browser)) throw new Error(`Unknown browser: ${browser}`);
      const r = toWebResult(await visitSite(args[0], { ...config.visit, browser }));
      rows.push({
        browser, version: r.browserVersion, status: r.scanStatus, reason: r.errorCode, trackers: r.knownTrackers?.length ?? null,
        otherHosts: r.otherThirdParty?.length ?? null, cookies: r.cookies?.length ?? null,
        thirdPartyCookies: r.cookies?.filter((c) => c.thirdParty).length ?? null, signals: r.fingerprinting?.length ?? null, score: r.privacyScore,
      });
    }
    return console.table(rows);
  }
  if (command === "release") return print(await releaseDataset(config, { confirm: values.confirm }));

  const db = await openDatabase({ dir: values.db });
  try {
    if (!["status", "validate"].includes(command) && !(await db.tryLock())) throw new Error("Another pipeline job is running.");
    const deadline = Date.now() + (Number(values.minutes) || 60) * 60000;
    switch (command) {
      case "batch": {
        need();
        await enqueueManual(db, config, args);
        const collection = await collect(db, config, { log: logVisit, deadline });
        const { rows, report } = await exportAndValidate(db, config);
        print({ collection, rows, validation: report.ok ? "passed" : "failed", folder: EXPORT_DIR });
        if (!report.ok) process.exitCode = 1;
        break;
      }
      case "discover": print(await selectSites(db, config)); break;
      case "scan": print(await collect(db, config, { log: logVisit, deadline })); break;
      case "export": print(await exportDataset(db, config)); break;
      case "validate": {
        const report = await validateDataset(db, config);
        saveReport(report);
        print(report);
        if (!report.ok) process.exitCode = 1;
        break;
      }
      case "publish": print(await publishDataset(db, config, { publish: values.publish, create: values.create, log })); break;
      case "details": {
        await exportDataset(db, config);
        print(await updateDetails(config, { cover: true }));
        break;
      }
      case "run": print(await runPipeline(db, config, { publish: values.publish, create: values.create, minutes: Number(values.minutes) || 60 })); break;
      case "exclude": need(); print(`${await excludeSite(db, args[0])} will not be visited again.`); break;
      case "status":
        print({
          database: db.kind,
          queue: await db.query("select status, count(*)::int as visits from queue group by status order by status"),
          sites: await db.query("select eligibility_status, count(*)::int as sites from sites group by 1 order by 1"),
          runs: await db.query("select run_id, started_at, finished_at, status from runs order by run_id desc limit 5"),
          publications: await db.query("select dataset, status, started_at, version_notes, error from publications order by publication_id desc limit 5"),
        });
        break;
      default: throw new Error(`Unknown command: ${command}\n\n${HELP}`);
    }
  } finally {
    await db.close();
  }
}

if (import.meta.main ?? process.argv[1]?.endsWith("cli.js")) {
  main().catch((err) => {
    console.error(scrub(err.message));
    process.exitCode = 1;
  });
}
