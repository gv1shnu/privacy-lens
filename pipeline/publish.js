// Uploads a validated export with the official Kaggle CLI. Nothing is sent unless
// PUBLISH_ENABLED is "true" and the caller also passes `publish`.
import { execFile } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DATASET_SCHEMA_VERSION, EXPORT_DIR, TABLES, rowHash } from "./export.js";
import { sha256 } from "./ids.js";
import { insert } from "./db.js";
import { validateDataset } from "./validate.js";

const COVER_IMAGE = fileURLToPath(new URL("../docs/dataset-cover-image.png", import.meta.url));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Error text goes to logs and the database, so remove anything secret from it. */
export function scrub(text, env = process.env) {
  let out = String(text);
  for (const name of ["KAGGLE_API_TOKEN", "KAGGLE_KEY", "DATABASE_URL"]) if (env[name]) out = out.replaceAll(env[name], "[hidden]");
  return out.replace(/KGAT_\w+/g, "[hidden]").slice(-1500);
}

/** Runs the CLI without a shell. The token reaches it only through the environment. */
export function kaggleCli(args, env = process.env) {
  return new Promise((resolve, reject) => {
    execFile(env.KAGGLE_CLI || "kaggle", args, { env, timeout: 15 * 60000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const output = `${stdout}\n${stderr}`;
      // The CLI can report a failed upload and still exit normally.
      if (err || /creation error|not valid tags/i.test(output)) {
        const error = new Error(scrub(output.trim() || err?.message, env));
        error.invalidTagsOnly = !err && !/creation error/i.test(output);
        return reject(error);
      }
      resolve(stdout);
    });
  });
}

async function remoteStatus(kaggle, dataset) {
  try {
    const out = await kaggle(["datasets", "status", dataset, "--format", "json"]);
    const { status, current_version_number: version } = JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1));
    return { exists: true, status: String(status).toLowerCase(), version: Number(version) || 0 };
  } catch (err) {
    // Kaggle answers 403 as well as 404 for a dataset that does not exist.
    if (/\b(404|403)\b|not found|forbidden/i.test(err.message)) return { exists: false, status: null, version: 0 };
    throw err;
  }
}

function contentHash(dir) {
  return sha256(TABLES.map(({ file }) => sha256(readFileSync(join(dir, file)))).join());
}

async function versionNotes(db, scans) {
  const count = (s) => scans.filter((x) => x.scan_status === s).length;
  const sites = [...new Set(scans.map((s) => s.site_id))];
  const [{ n: seen }] = await db.query("select count(distinct site_id)::int as n from scans where site_id = any($1) and scan_id in (select scan_id from published_scans)", [sites]);
  const days = scans.map((s) => s.scanned_at.toISOString().slice(0, 10)).sort();
  return `${days[0]} to ${days.at(-1)} UTC: ${sites.length - seen} new sites, ${seen} revisited, ${scans.length} visits ` +
    `(${count("complete")} complete, ${count("partial")} partial, ${count("blocked")} blocked, ${count("failed") + count("unsupported")} failed). ` +
    `Scanner ${[...new Set(scans.map((s) => s.scanner_version))].join(", ")}.`;
}

const markPublished = (db, publication) => db.tx(async (q) => {
  for (const [scanId, hash] of Object.entries(publication.scan_hashes)) {
    await insert(q, "published_scans", { scan_id: scanId, row_hash: hash, schema_version: DATASET_SCHEMA_VERSION, publication_id: publication.publication_id }, "on conflict do nothing");
  }
  await q("update publications set status = 'published', finished_at = now() where publication_id = $1", [publication.publication_id]);
});
const markFailed = (db, id, error) => db.query("update publications set status = 'failed', finished_at = now(), error = $2 where publication_id = $1", [id, scrub(error)]);

/** An earlier job may have uploaded and then died. Ask Kaggle before sending again. */
async function settleUnfinished(db, dataset, remote, log) {
  for (const p of await db.query("select * from publications where dataset = $1 and status = 'uploading' order by publication_id", [dataset])) {
    if (remote.exists && remote.version > p.version_before) {
      if (remote.status !== "ready") throw new Error(`An earlier upload is still "${remote.status}" on Kaggle. Try again later.`);
      await markPublished(db, p);
      log("An earlier upload had reached Kaggle. Recorded it as published.");
    } else await markFailed(db, p.publication_id, "The upload never appeared on Kaggle.");
  }
}

/** Reads the page details that Kaggle holds now. */
async function remoteDetails(kaggle, dataset) {
  const temp = mkdtempSync(join(tmpdir(), "pl-details-"));
  try {
    await kaggle(["datasets", "metadata", dataset, "-p", temp]);
    const answer = JSON.parse(readFileSync(join(temp, "dataset-metadata.json"), "utf8"));
    return answer.info ?? answer;
  } finally {
    rmSync(temp, { recursive: true });
  }
}

async function sendDetails(kaggle, dataset, dir, now, { isPrivate, cover = false }) {
  const metadata = { ...JSON.parse(readFileSync(join(dir, "dataset-metadata.json"), "utf8")), isPrivate };
  // An update replaces these, and accepts a licence only by the name Kaggle itself uses for it.
  for (const key of ["licenses", "collaborators"]) if (now[key]?.length) metadata[key] = now[key];
  const temp = mkdtempSync(join(tmpdir(), "pl-details-"));
  try {
    writeFileSync(join(temp, "dataset-metadata.json"), JSON.stringify(metadata));
    // The CLI uploads an image with this name when it is next to the metadata.
    if (cover) copyFileSync(COVER_IMAGE, join(temp, "dataset-cover-image.png"));
    await kaggle(["datasets", "metadata", dataset, "--update", "-p", temp]);
  } finally {
    rmSync(temp, { recursive: true });
  }
}

/**
 * Fills in the dataset page: file descriptions, sources and update frequency. Kaggle
 * ignores these when files are uploaded. It also ignores the column descriptions sent here. The CLI makes a dataset
 * public unless it is told otherwise, so the current visibility is always sent back.
 */
export async function updateDetails(config, { cover = false, dir = EXPORT_DIR, kaggle = kaggleCli, env = process.env } = {}) {
  if (env.PUBLISH_ENABLED !== "true") throw new Error("PUBLISH_ENABLED is not true. Nothing was changed.");
  const dataset = `${config.kaggle.owner}/${config.kaggle.slug}`;
  const now = await remoteDetails(kaggle, dataset);
  // Kaggle leaves out isPrivate when it is false, so check that this is a real answer.
  if (!now.datasetId || ![true, false, undefined].includes(now.isPrivate)) throw new Error("Kaggle did not say whether the dataset is private. Nothing was changed.");
  const isPrivate = now.isPrivate === true;
  await sendDetails(kaggle, dataset, dir, now, { isPrivate, cover });
  return { status: "details_updated", dataset, visibility: isPrivate ? "private" : "public" };
}

export async function publishDataset(db, config, { publish = false, create = false, dir = EXPORT_DIR, kaggle = kaggleCli, env = process.env, log = () => {} } = {}) {
  const { owner, slug, statusPolls, statusPollMs } = config.kaggle;
  const live = publish && env.PUBLISH_ENABLED === "true";
  if (live && !owner) throw new Error("KAGGLE_OWNER is not set.");
  if (live && !env.KAGGLE_API_TOKEN) throw new Error("KAGGLE_API_TOKEN is not set.");
  const dataset = `${owner}/${slug}`;
  const report = await validateDataset(db, config, dir);
  if (!report.ok) throw new Error(`Validation failed: ${report.blockers.map((b) => b.check).join(", ")}. Nothing was published.`);

  let remote = null;
  if (live) {
    remote = await remoteStatus(kaggle, dataset);
    await settleUnfinished(db, dataset, remote, log);
  }
  const scans = await db.query("select * from scans where scan_id not in (select scan_id from published_scans) order by scanned_at, scan_id");
  if (!scans.length) return { status: "no_new_data" };
  const notes = await versionNotes(db, scans);
  if (!live) return { status: "dry_run", dataset: owner ? dataset : null, notes, newScans: scans.length };

  if (!remote.exists && !create) throw new Error(`${dataset} was not found, or this token cannot see it. To create it as a private dataset, run once with --create.`);
  const [publication] = await insert(db.query, "publications", {
    dataset, content_hash: contentHash(dir), status: "uploading", version_before: remote.version, version_notes: notes,
    scan_hashes: JSON.stringify(Object.fromEntries(scans.map((s) => [s.scan_id, rowHash(s)]))),
  }, "returning *");
  // `create` without --public makes a private dataset. This code never passes --public.
  const args = remote.exists ? ["datasets", "version", "-p", dir, "-m", notes] : ["datasets", "create", "-p", dir];
  try {
    await kaggle(args);
  } catch (err) {
    if (!err.invalidTagsOnly) {
      // The upload may still have arrived, so the record stays open. The next run
      // asks Kaggle whether it did, before it uploads anything again.
      await db.query("update publications set error = $2 where publication_id = $1", [publication.publication_id, scrub(err.message, env)]);
      throw new Error(`Kaggle upload failed: ${scrub(err.message, env)}`);
    }
    log("Kaggle ignored some keywords.");
  }
  for (let i = 0; i < statusPolls; i++) {
    const now = await remoteStatus(kaggle, dataset);
    if (now.exists && now.version > remote.version) {
      if (now.status === "ready") {
        await markPublished(db, publication);
        // The data has arrived, so a problem with the page text must not fail the run.
        await updateDetails(config, { cover: !remote.exists, dir, kaggle, env })
          .catch((err) => log(`Warning: the page details were not updated. ${scrub(err.message, env)}`));
        return { status: remote.exists ? "published" : "created_private", dataset, version: now.version, notes, newScans: scans.length };
      }
      if (/error|fail/.test(now.status)) {
        await markFailed(db, publication.publication_id, `Kaggle reported "${now.status}".`);
        throw new Error(`Kaggle could not process the upload (${now.status}).`);
      }
    }
    await wait(statusPollMs);
  }
  throw new Error("Kaggle has not confirmed the new version yet. The next run will check it before uploading again.");
}

/** Make the dataset public. Needs its own switch, so no schedule can do it. */
export async function releaseDataset(config, { confirm, dir = EXPORT_DIR, kaggle = kaggleCli, env = process.env } = {}) {
  const dataset = `${config.kaggle.owner}/${config.kaggle.slug}`;
  if (env.KAGGLE_RELEASE_PUBLIC !== "true" || confirm !== dataset) {
    throw new Error(`To make the dataset public, set KAGGLE_RELEASE_PUBLIC=true and pass --confirm ${dataset}`);
  }
  await sendDetails(kaggle, dataset, dir, await remoteDetails(kaggle, dataset), { isPrivate: false });
  return { status: "public", dataset };
}
