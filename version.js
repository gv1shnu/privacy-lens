import { readFileSync } from "node:fs";

export const SCANNER_VERSION = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version;
export const SCORE_VERSION = "heuristic-2";
