// The gate between collection and Kaggle. It reads the exported files back, so it
// checks what would really be uploaded. Blockers stop publication, warnings do not.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { SIGNALS } from "../collectors/signals.js";
import { parseCsv } from "./csv.js";
import { DATASET_SCHEMA_VERSION, EXPORT_DIR, TABLES, rowHash } from "./export.js";
import { FORBIDDEN, redactHost } from "./redact.js";

const MAX_EXAMPLES = 5;
const MEASURES = ["known_tracker_count", "other_third_party_host_count", "cookie_count", "third_party_cookie_count", "browser_signal_count", "form_category_count"];
const OTHER_FILES = ["dataset-metadata.json", "data_dictionary.json", "README.md"];

function convert(value, property) {
  if (value === null) return null;
  const type = [property.type].flat().find((t) => t !== "null");
  if (type === "integer") return /^-?\d+$/.test(value) ? Number(value) : value;
  if (type === "boolean") return value === "true" ? true : value === "false" ? false : value;
  return value;
}

export async function validateDataset(db, config, dir = EXPORT_DIR, now = new Date()) {
  const found = { blockers: new Map(), warnings: new Map() };
  const note = (level, check, example) => {
    const entry = found[level].get(check) || { check, count: 0, examples: [] };
    entry.count++;
    if (entry.examples.length < MAX_EXAMPLES) entry.examples.push(example);
    found[level].set(check, entry);
  };
  const block = (check, example) => note("blockers", check, example);
  const warn = (check, example) => note("warnings", check, example);

  // Files, columns, types, required values and unique identifiers.
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  const data = {};
  for (const { file, key, schema, columns } of TABLES) {
    data[file] = [];
    if (!existsSync(join(dir, file))) { block("missing_file", file); continue; }
    const text = readFileSync(join(dir, file), "utf8");
    // Name the kind of secret and the line, never the secret itself.
    text.split("\n").forEach((line, i) => {
      for (const [kind, pattern] of FORBIDDEN) if (pattern.test(line)) block("sensitive_content", `${file} line ${i + 1}: ${kind}`);
    });
    let csv;
    try { csv = parseCsv(text); } catch (err) { block("unreadable_file", `${file}: ${err.message}`); continue; }
    if (csv.columns.join() !== columns.join()) { block("wrong_columns", file); continue; }
    const check = ajv.compile(schema);
    const ids = new Set();
    csv.rows.forEach((cells, i) => {
      if (cells.length !== columns.length) return block("wrong_cell_count", `${file} row ${i + 1}`);
      const row = Object.fromEntries(columns.map((c, n) => [c, convert(cells[n], schema.properties[c])]));
      if (!check(row)) for (const e of check.errors) block("schema", `${file} row ${i + 1}: ${e.instancePath.slice(1)} ${e.message}`);
      if (ids.has(row[key])) block("duplicate_id", `${file}: ${row[key]}`);
      ids.add(row[key]);
      data[file].push(row);
    });
  }
  for (const file of OTHER_FILES) {
    if (!existsSync(join(dir, file))) { block("missing_file", file); continue; }
    const text = readFileSync(join(dir, file), "utf8");
    for (const [kind, pattern] of FORBIDDEN) if (kind !== "query_string" && pattern.test(text)) block("sensitive_content", `${file}: ${kind}`);
  }

  const scans = data["website_scans.csv"];
  const scanById = new Map(scans.map((s) => [s.scan_id, s]));
  const siteById = new Map(data["sites.csv"].map((s) => [s.site_id, s]));

  // Links between tables.
  const children = {};
  for (const file of ["tracker_observations.csv", "browser_signals.csv", "cookie_observations.csv", "form_observations.csv"]) {
    children[file] = Map.groupBy(data[file], (r) => r.scan_id);
    for (const id of children[file].keys()) if (!scanById.has(id)) block("orphan_row", `${file}: ${id}`);
  }

  // Each visit on its own.
  const visits = new Set();
  const failures = new Map(data["scan_failures.csv"].map((f) => [f.scan_id, f]));
  for (const s of scans) {
    const id = s.scan_id;
    const rows = (file) => children[file].get(id) || [];
    const site = siteById.get(s.site_id);
    if (!site) block("orphan_row", `website_scans.csv: ${id}`);
    else if (site.domain !== s.domain) block("domain_mismatch", id);
    const visit = `${s.site_id}|${s.browser}|${s.scanned_at}`;
    if (visits.has(visit)) block("duplicate_visit", id);
    visits.add(visit);
    if (Date.parse(s.scanned_at) > now.getTime() + 300000) block("future_timestamp", id);

    const measured = s.scan_status === "complete" || s.scan_status === "partial";
    if (s.privacy_score !== null && s.scan_status !== "complete") block("score_without_complete_scan", id);
    if (s.scan_status === "complete") {
      if (s.privacy_score === null || MEASURES.some((m) => s[m] === null)) block("complete_scan_missing_values", id);
      if (s.error_code !== null) block("complete_scan_with_error", id);
      if (!(s.http_status >= 200 && s.http_status < 400)) block("complete_scan_bad_http_status", id);
    } else if (s.error_code === null) block("incomplete_scan_without_reason", id);
    if (!measured && [...MEASURES, "page_text_length"].some((m) => s[m] !== null)) block("unmeasured_scan_has_values", id);
    if (measured && (!s.browser_version || !s.cookie_policy)) block("browser_details_missing", id);

    // The counts must equal the evidence rows, and no evidence may exist without a count.
    const cookies = rows("cookie_observations.csv");
    const trackers = rows("tracker_observations.csv");
    const signals = rows("browser_signals.csv");
    const forms = rows("form_observations.csv");
    const expected = {
      cookie_count: cookies.length, third_party_cookie_count: cookies.filter((c) => c.third_party).length,
      known_tracker_count: new Set(trackers.filter((t) => t.is_tracking_category).map((t) => t.provider)).size,
      browser_signal_count: signals.length, form_category_count: new Set(forms.map((f) => f.field_category)).size,
    };
    for (const [column, n] of Object.entries(expected)) if ((s[column] ?? 0) !== n) block("count_mismatch", `${id}: ${column}`);
    if (s.known_tracker_count === null && trackers.length) block("count_mismatch", `${id}: tracker rows`);
    if ((s.browser_signal_count === null) !== (s.unsupported_signals === null)) block("signal_capability_missing", id);
    const unsupported = (s.unsupported_signals || "none").split(";").filter((x) => x !== "none");
    for (const name of unsupported) if (!SIGNALS[name]) block("signal_capability_unknown", `${id}: ${name}`);
    for (const x of signals) if (unsupported.includes(x.signal_type)) block("unsupported_signal_observed", `${id}: ${x.signal_type}`);

    const failure = failures.get(id);
    if (Boolean(failure) !== (s.scan_status !== "complete")) block("failure_table_mismatch", id);
    else if (failure && (failure.error_code !== s.error_code || failure.scan_status !== s.scan_status)) block("failure_table_mismatch", id);
  }
  for (const id of failures.keys()) if (!scanById.has(id)) block("orphan_row", `scan_failures.csv: ${id}`);

  // Every match must follow from its own evidence.
  for (const t of data["tracker_observations.csv"]) {
    const ruleHost = String(t.matched_rule).split("/")[0];
    if (t.observed_host !== ruleHost && !String(t.observed_host).endsWith("." + ruleHost)) block("unsupported_match", t.observation_id);
  }
  for (const [file, column] of [["tracker_observations.csv", "observed_host"], ["cookie_observations.csv", "cookie_domain"], ["browser_signals.csv", "caller_host"], ["website_scans.csv", "final_domain"]]) {
    for (const r of data[file]) if (r[column] && redactHost(r[column]) !== r[column]) block("identifier_in_host", `${file}: ${r[TABLES.find((t) => t.file === file).key]}`);
  }

  // Published history must survive unchanged.
  const published = await db.query("select scan_id, row_hash, schema_version from published_scans");
  const publishedIds = new Set(published.map((p) => p.scan_id));
  for (const p of published) {
    const row = scanById.get(p.scan_id);
    if (!row) block("published_scan_missing", p.scan_id);
    else if (p.schema_version === DATASET_SCHEMA_VERSION && rowHash(row) !== p.row_hash) block("published_scan_changed", p.scan_id);
  }

  // Sudden changes usually mean the scanner broke, not that the web changed.
  const limits = config.validation;
  const fresh = scans.filter((s) => !publishedIds.has(s.scan_id));
  const mean = (rows, column) => rows.reduce((n, r) => n + r[column], 0) / rows.length;
  for (const browser of config.browsers) {
    const latest = fresh.filter((s) => s.browser === browser);
    const earlier = scans.filter((s) => s.browser === browser && publishedIds.has(s.scan_id));
    if (fresh.length && !latest.length) warn("browser_without_new_visits", browser);
    if (latest.length < limits.minimumSample) continue;
    const rate = latest.filter((s) => s.scan_status !== "complete").length / latest.length;
    const text = `${browser}: ${Math.round(rate * 100)}% of ${latest.length} new visits were not complete`;
    if (rate >= limits.incompleteRateStop) block("too_many_incomplete_visits", text);
    else if (rate >= limits.incompleteRateWarn) warn("many_incomplete_visits", text);
    for (const column of ["known_tracker_count", "cookie_count"]) {
      const a = latest.filter((s) => s.scan_status === "complete");
      const b = earlier.filter((s) => s.scan_status === "complete");
      if (a.length < limits.minimumSample || b.length < limits.minimumSample || !mean(b, column)) continue;
      const drop = 1 - mean(a, column) / mean(b, column);
      const detail = `${browser}: mean ${column} fell by ${Math.round(drop * 100)}%`;
      if (drop >= limits.trackerDropStop) block("sudden_drop", detail);
      else if (drop >= limits.trackerDropWarn) warn("sudden_drop", detail);
    }
  }

  const blockers = [...found.blockers.values()], warnings = [...found.warnings.values()];
  return {
    ok: blockers.length === 0, checkedAt: now.toISOString(), blockers, warnings,
    rows: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v.length])), newScans: fresh.length,
  };
}
