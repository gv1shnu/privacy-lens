import { readFileSync } from "node:fs";
import { BROWSERS } from "../browsers/index.js";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

export function parseExclusions(text) {
  return text.split("\n").map((l) => l.replace(/#.*/, "").trim().toLowerCase()).filter(Boolean);
}

/** Settings from config/pipeline.json, with a few environment overrides. */
export function loadConfig(env = process.env, file = "../config/pipeline.json") {
  const config = JSON.parse(read(file));
  if (env.PIPELINE_BROWSERS) config.browsers = env.PIPELINE_BROWSERS.split(",").map((b) => b.trim()).filter(Boolean);
  const unknown = config.browsers.filter((b) => !BROWSERS.includes(b));
  if (unknown.length || !config.browsers.length) throw new Error(`Unknown browsers in configuration: ${unknown.join(", ") || "(none set)"}`);
  if (env.DISCOVERY_SEED) config.discovery.seed = env.DISCOVERY_SEED;
  if (env.KAGGLE_DATASET_SLUG) config.kaggle.slug = env.KAGGLE_DATASET_SLUG;
  config.kaggle.owner = env.KAGGLE_OWNER || config.kaggle.owner || null;
  config.exclusions = parseExclusions(read("../config/exclusions.txt"));
  return config;
}
