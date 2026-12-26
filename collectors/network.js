import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isThirdParty, matchesTracker } from "../domains.js";

const raw = readFileSync(new URL("../data/trackers.json", import.meta.url), "utf8");
export const trackerDb = JSON.parse(raw).trackers;
export const RULE_VERSION = "trackers-" + createHash("sha256").update(raw).digest("hex").slice(0, 12);

// Providers in the other categories (cdn, security, consent, performance) are
// matched and reported, but are not counted as trackers.
export const TRACKING_CATEGORIES = new Set(["advertising", "analytics", "session-replay", "marketing", "ab-testing"]);

// Longest rule first, so an explicit path rule wins over its bare host.
const rules = [...trackerDb].sort((a, b) => b.match.length - a.match.length);

/**
 * Classify URLs that actually returned a response. A match states which provider
 * operates the endpoint. It does not establish what data was sent or its use.
 */
export function observeNetwork(urls, pageHost) {
  const observations = new Map();
  const otherThirdPartyHosts = new Set();
  const responseHosts = new Set();
  for (const href of urls) {
    let url;
    try { url = new URL(href); } catch { continue; }
    if (!["http:", "https:"].includes(url.protocol)) continue;
    const host = url.hostname.toLowerCase();
    responseHosts.add(host);
    if (!isThirdParty(host, pageHost)) continue;
    const rule = rules.find((r) => matchesTracker(url, r.match));
    if (!rule) { otherThirdPartyHosts.add(host); continue; }
    observations.set(`${rule.match}|${host}`, {
      provider: rule.owner, category: rule.category, observedHost: host, matchedRule: rule.match,
      ruleVersion: RULE_VERSION, evidenceType: "network_response", typicalPurpose: rule.collects,
    });
  }
  // A host with at least one matched endpoint is not also "other".
  for (const o of observations.values()) otherThirdPartyHosts.delete(o.observedHost);
  return { observations: [...observations.values()], otherThirdPartyHosts: [...otherThirdPartyHosts], responseHosts: [...responseHosts] };
}

/** Distinct tracking providers, so several endpoints of one company count once. */
export function countTrackers(observations) {
  return new Set(observations.filter((o) => TRACKING_CATEGORIES.has(o.category)).map((o) => o.provider)).size;
}
