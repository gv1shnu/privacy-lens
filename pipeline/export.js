// Writes the full history to exports/kaggle. The JSON schemas define the columns,
// so the files, the data dictionary and the validation can never disagree.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ERROR_REASONS } from "../status.js";
import { SCANNER_VERSION } from "../version.js";
import { toCsv } from "./csv.js";
import { sha256 } from "./ids.js";

/** Raise this when columns change, so old rows are not compared with new ones. */
export const DATASET_SCHEMA_VERSION = "1";
export const EXPORT_DIR = fileURLToPath(new URL("../exports/kaggle", import.meta.url));

const loadSchema = (name) => JSON.parse(readFileSync(new URL(`../schemas/${name}.schema.json`, import.meta.url), "utf8"));
// Order matters: parents come before the tables that refer to them.
export const TABLES = [
  ["site", "site_id"], ["website-scan", "scan_id"], ["tracker-observation", "observation_id"], ["browser-signal", "signal_id"],
  ["cookie-observation", "cookie_observation_id"], ["form-observation", "form_observation_id"], ["scan-failure", "scan_id"],
].map(([name, key]) => {
  const schema = loadSchema(name);
  return { file: schema.title, key, schema, columns: Object.keys(schema.properties) };
});
const columnsOf = (file) => TABLES.find((t) => t.file === file).columns;

const baseType = (p) => [p.type].flat().find((t) => t !== "null");
const kaggleType = (p) => (p.format === "date-time" ? "datetime" : baseType(p) === "number" ? "numeric" : baseType(p));
const isNullable = (p) => [p.type].flat().includes("null");

/** Fingerprint of a published visit. Rank is left out because its release is optional. */
export const rowHash = (row) => sha256(JSON.stringify(columnsOf("website_scans.csv").filter((c) => c !== "source_rank").map((c) => {
  const v = row[c] ?? null;
  return v instanceof Date ? v.toISOString() : v;
})));

export function dataDictionary() {
  return {
    schema_version: DATASET_SCHEMA_VERSION,
    notes: ["An empty cell means the value was not measured or does not apply. It never means zero.", "All times are UTC."],
    files: TABLES.map(({ file, key, schema }) => ({
      file, description: schema.description, primary_key: key,
      columns: Object.entries(schema.properties).map(([name, p]) => ({
        name, type: p.format === "date-time" ? "datetime" : baseType(p), nullable: isNullable(p), description: p.description,
        ...(p.enum ? { allowed_values: p.enum.filter((v) => v !== null) } : {}),
      })),
    })),
  };
}

export async function readTables(db, config) {
  const scans = await db.query("select * from scans order by scanned_at, scan_id");
  if (!config.export.publishSourceRank) for (const s of scans) s.source_rank = null;
  const child = (table, id) => db.query(`select t.* from ${table} t join scans s using (scan_id) order by s.scanned_at, t.scan_id, t.${id}`);
  return {
    // A site that was excluded before any visit is not listed: its removal request is private.
    "sites.csv": await db.query(`select * from sites where eligibility_status <> 'excluded'
      or exists (select 1 from scans where scans.site_id = sites.site_id) order by first_discovered_at, site_id`),
    "website_scans.csv": scans,
    "tracker_observations.csv": await child("tracker_observations", "observation_id"),
    "browser_signals.csv": await child("browser_signals", "signal_id"),
    "cookie_observations.csv": await child("cookie_observations", "cookie_observation_id"),
    "form_observations.csv": await child("form_observations", "form_observation_id"),
    "scan_failures.csv": scans.filter((s) => s.scan_status !== "complete").map((s) => ({ ...s, reason: ERROR_REASONS[s.error_code] ?? null })),
  };
}

function summary(tables) {
  const scans = tables["website_scans.csv"];
  const days = scans.map((s) => s.scanned_at.toISOString().slice(0, 10));
  const by = (key) => Object.entries(Object.groupBy(scans, (s) => s[key])).map(([k, v]) => `${k}: ${v.length}`).join(", ") || "none";
  return [
    `- Websites visited: ${new Set(scans.map((s) => s.site_id)).size}`,
    `- Visits: ${scans.length} (${by("scan_status")})`,
    `- Browsers: ${by("browser")}`,
    `- Dates (UTC): ${days.length ? `${days[0]} to ${days.at(-1)}` : "none"}`,
    `- Scanner version: ${SCANNER_VERSION}`,
  ].join("\n");
}

function metadata(config, readme) {
  const { owner, slug, title, subtitle, license, keywords, sources } = config.kaggle;
  return {
    title, subtitle, id: `${owner || "INSERT_OWNER"}/${slug}`, licenses: [{ name: license }], keywords,
    // Kaggle shows the title above the text already.
    description: readme.replace(/^# .*\n+/, ""), expectedUpdateFrequency: "daily", userSpecifiedSources: sources,
    resources: [...TABLES.map(({ file, schema }) => ({
      path: file, description: schema.description,
      schema: { fields: Object.entries(schema.properties).map(([name, p]) => ({ name, description: p.description, type: kaggleType(p) })) },
    })),
    { path: "README.md", description: "How the data was collected, what each measurement means and its limits. Read this first." },
    { path: "data_dictionary.json", description: "Every file and column with its type, meaning and allowed values." }],
  };
}

export async function exportDataset(db, config, dir = EXPORT_DIR) {
  const tables = await readTables(db, config);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const { file, columns } of TABLES) writeFileSync(join(dir, file), toCsv(columns, tables[file]));
  const methodology = readFileSync(new URL("../docs/dataset-methodology.md", import.meta.url), "utf8");
  const readme = methodology.replace("<!-- snapshot -->", summary(tables));
  const write = (name, data) => writeFileSync(join(dir, name), JSON.stringify(data, null, 2) + "\n");
  writeFileSync(join(dir, "README.md"), readme);
  write("data_dictionary.json", dataDictionary());
  write("dataset-metadata.json", metadata(config, readme));
  return { dir, rows: Object.fromEntries(Object.entries(tables).map(([k, v]) => [k, v.length])) };
}
