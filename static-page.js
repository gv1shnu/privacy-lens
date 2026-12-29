// Reads the first HTML of a page for the static scan. scanner.js runs this file
// in a worker thread and stops it when it takes too long.
import { parentPort, workerData } from "node:worker_threads";
import * as cheerio from "cheerio";
import { classifyFields } from "./fields.js";

/** Pull every external resource URL referenced in the HTML. */
function extractResourceHosts($, pageUrl) {
  const urls = new Set();
  const add = (val) => {
    if (!val) return;
    try {
      const u = new URL(val, pageUrl);
      if (u.protocol !== "http:" && u.protocol !== "https:") return; // skip data:, blob:, mailto:, etc.
      if (!u.hostname) return;
      urls.add(u.href);
    } catch { /* ignore malformed */ }
  };
  $("script[src]").each((_, el) => add($(el).attr("src")));
  $("img[src]").each((_, el) => add($(el).attr("src")));
  $("iframe[src]").each((_, el) => add($(el).attr("src")));
  $('link[rel="stylesheet"][href], link[rel="preload"][href], link[rel="modulepreload"][href], link[rel="preconnect"][href]').each((_, el) => add($(el).attr("href")));
  $("source[src]").each((_, el) => add($(el).attr("src")));
  return [...urls];
}

/** Detect forms and the kinds of personal data they ask FROM the user. */
function extractDataFromYou($) {
  // Static HTML cannot establish computed visibility. Exclude obvious hidden fields.
  const fields = [];
  const labels = new Map();
  $("label[for]").each((_, el) => {
    const id = $(el).attr("for");
    labels.set(id, (labels.get(id) || "") + $(el).text());
  });
  $("input, textarea, select").each((_, el) => {
    const node = $(el);
    if (node.is("[hidden], [disabled], [inert]") || node.parents("[hidden], [inert]").length ||
        /display\s*:\s*none|visibility\s*:\s*hidden/i.test(node.attr("style") || "")) return;
    fields.push({
      type: node.attr("type"), name: node.attr("name"), id: node.attr("id"),
      autocomplete: node.attr("autocomplete"), placeholder: node.attr("placeholder"),
      label: node.attr("id") ? labels.get(node.attr("id")) || "" : node.closest("label").text(),
    });
  });
  return classifyFields(fields);
}

const $ = cheerio.load(workerData.html);
parentPort.postMessage({
  title: $("title").first().text(),
  resourceUrls: extractResourceHosts($, workerData.pageUrl),
  dataFromYou: extractDataFromYou($),
});
