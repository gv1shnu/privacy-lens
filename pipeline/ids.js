import { createHash } from "node:crypto";

export const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/** Same input, same identifier. Repeating a step can therefore never duplicate a row. */
export const stableId = (prefix, ...parts) => `${prefix}_${sha256(parts.join("\u001f")).slice(0, 20)}`;

export const utcDay = (date = new Date()) => date.toISOString().slice(0, 10);
export const addDays = (date, days) => new Date(date.getTime() + days * 86400000);
