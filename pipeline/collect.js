// Works through the queue: checks robots.txt, visits each site in each browser,
// and stores every outcome in one transaction.
import robotsParser from "robots-parser";
import { visitSite } from "../visit.js";
import { SIGNALS } from "../collectors/signals.js";
import { countTrackers, TRACKING_CATEGORIES } from "../collectors/network.js";
import { safeFetch } from "../security/netguard.js";
import { insert } from "./db.js";
import { stableId, addDays } from "./ids.js";
import { isExcluded } from "./discovery.js";
import { redactHost, redactUrl } from "./redact.js";

const TRANSIENT = new Set(["browser_error", "connection_error", "dns_error", "navigation_timeout", "navigation_error"]);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Turn a visit into database rows. Null stays null: it means "not measured". */
export function toRows(item, visit, attempts) {
  const scanId = stableId("scan", item.queue_id);
  const measured = visit.scanStatus === "complete" || visit.scanStatus === "partial";
  const child = (prefix, idName, items, make, key) => {
    const rows = new Map();
    for (const x of (measured && items) || []) {
      const row = make(x);
      const id = stableId(prefix, scanId, key(row, x));
      rows.set(id, { [idName]: id, scan_id: scanId, ...row });
    }
    return [...rows.values()];
  };
  const trackers = child("obs", "observation_id", visit.network?.observations, (o) => ({
    provider: o.provider, category: o.category, is_tracking_category: TRACKING_CATEGORIES.has(o.category),
    observed_host: redactHost(o.observedHost), matched_rule: o.matchedRule, rule_version: o.ruleVersion, evidence_type: o.evidenceType,
  }), (r) => `${r.matched_rule}|${r.observed_host}`);
  const signals = child("sig", "signal_id", visit.signals, (s) => ({
    signal_type: s.type, evidence_source: s.evidenceSource, caller_host: redactHost(s.callerHost), interpretation: SIGNALS[s.type].interpretation,
  }), (r) => `${r.signal_type}|${r.evidence_source}|${r.caller_host}`);
  // The cookie's name only separates rows inside the hash. It is not stored.
  const cookies = child("cookie", "cookie_observation_id", visit.cookies, (c) => ({
    cookie_domain: redactHost(c.domain), third_party: c.thirdParty, persistent: c.persistent, secure: c.secure, http_only: c.httpOnly, same_site: c.sameSite?.toLowerCase() ?? null,
  }), (r, c) => `${c.name}|${c.domain}`);
  const forms = child("form", "form_observation_id", visit.forms, (f) => ({
    field_category: f.label, evidence_source: f.evidenceSource,
  }), (r) => `${r.field_category}|${r.evidence_source}`);
  const count = (source, n) => (measured && source ? n() : null);

  return {
    scan: {
      scan_id: scanId, queue_id: item.queue_id, site_id: item.site_id, domain: item.domain,
      requested_url_redacted: redactUrl(visit.requestedUrl), final_domain: redactHost(visit.finalDomain),
      browser: visit.browser, browser_version: visit.browserVersion, cookie_policy: visit.cookiePolicy,
      scanned_at: visit.scannedAt, scan_status: visit.scanStatus, http_status: visit.httpStatus,
      consent_state: visit.consentState, visit_kind: item.kind, source: item.source,
      source_list_id: item.source_list_id, source_rank: item.source_rank, rank_band: item.rank_band,
      known_tracker_count: count(visit.network, () => countTrackers(visit.network.observations)),
      other_third_party_host_count: count(visit.network, () => visit.network.otherThirdPartyHosts.length),
      cookie_count: count(visit.cookies, () => cookies.length),
      third_party_cookie_count: count(visit.cookies, () => cookies.filter((c) => c.third_party).length),
      browser_signal_count: count(visit.signals, () => signals.length),
      form_category_count: count(visit.forms, () => new Set(forms.map((f) => f.field_category)).size),
      page_text_length: measured ? visit.textLength : null,
      unsupported_signals: measured && visit.unsupportedSignals ? visit.unsupportedSignals.join(";") || "none" : null,
      privacy_score: visit.scanStatus === "complete" ? visit.privacyScore : null,
      score_version: visit.scoreVersion, scanner_version: visit.scannerVersion,
      duration_ms: visit.durationMs, attempt_count: attempts, error_code: visit.errorCode,
    },
    tracker_observations: trackers, browser_signals: signals, cookie_observations: cookies, form_observations: forms,
  };
}

export async function saveVisit(db, item, visit, attempts) {
  const { scan, ...children } = toRows(item, visit, attempts);
  await db.tx(async (q) => {
    const added = await insert(q, "scans", scan, "on conflict do nothing returning scan_id");
    // A repeated save finds the existing scan and leaves it untouched.
    if (added.length) for (const [table, rows] of Object.entries(children)) for (const row of rows) await insert(q, table, row);
    await q("update queue set status = 'done', attempts = $2 where queue_id = $1", [item.queue_id, attempts]);
  });
  return scan;
}

/** Decide when a site is visited next, from the outcomes in all its browsers. */
export async function updateSite(db, config, siteId, statuses, now) {
  const [site] = await db.query("select source, consecutive_failures, consecutive_blocks, eligibility_status from sites where site_id = $1", [siteId]);
  if (site.eligibility_status === "excluded") return;
  const { cooldown } = config;
  const interval = site.source === "reference" ? config.reference.intervalDays : config.revisit.intervalDays;
  let next = addDays(now, interval), status = "eligible", failures = 0, blocks = 0;
  if (!statuses.some((s) => s === "complete" || s === "partial")) {
    if (statuses.includes("blocked")) {
      blocks = site.consecutive_blocks + 1;
      status = blocks >= cooldown.maxConsecutiveBlocks ? "retired_blocked" : "cooldown";
      next = addDays(now, cooldown.blockedDays);
    } else {
      failures = site.consecutive_failures + 1;
      status = failures >= cooldown.maxConsecutiveFailures ? "retired_failed" : "cooldown";
      next = addDays(now, cooldown.failedDays);
    }
  }
  await db.query(`update sites set last_scanned_at = $2, next_scan_at = $3, eligibility_status = $4, consecutive_failures = $5, consecutive_blocks = $6
                  where site_id = $1 and eligibility_status <> 'excluded'`,
  [siteId, now, status.startsWith("retired") ? null : next, status, failures, blocks]);
}

/** "allowed", "disallowed" or "unavailable" (RFC 9309), or null if nothing answered. */
export async function checkRobots(origin, userAgent, fetchOptions = {}) {
  let res;
  try {
    res = await safeFetch(`${origin}/robots.txt`, { timeoutMs: 10000, maxBytes: 512 * 1024, headers: { "user-agent": userAgent }, ...fetchOptions });
  } catch (err) {
    return err.code === "prohibited_address" ? "unavailable" : null;
  }
  if (res.status >= 500) return "unavailable";
  if (res.status !== 200) return "allowed";
  return robotsParser(`${origin}/robots.txt`, res.body.toString("utf8")).isAllowed(`${origin}/`, userAgent) === false ? "disallowed" : "allowed";
}

/**
 * Many sites answer only with www, or only without HTTPS. Use the first address
 * that answers, as a person would. If none does, the visit records the failure.
 */
export async function findOrigin(domain, userAgent, fetchOptions) {
  for (const origin of [`https://${domain}`, `https://www.${domain}`, `http://${domain}`, `http://www.${domain}`]) {
    const robots = await checkRobots(origin, userAgent, fetchOptions);
    if (robots) return { origin, robots };
  }
  return { origin: `https://${domain}`, robots: "allowed" };
}

/**
 * Visit everything that is queued. `visit`, `fetchOptions`, `visitOptions` and
 * `now` exist so tests can run the whole flow against local pages.
 */
export async function collect(db, config, options = {}) {
  const { visit = visitSite, visitOptions = {}, fetchOptions = {}, now = () => new Date(), log = () => {}, deadline = Infinity } = options;
  const { collection, robots } = config;
  // Rows left "running" belong to a job that died. The pipeline lock guarantees
  // that no other job is working on them now.
  await db.query("update queue set status = 'pending' where status = 'running'");
  await db.query("update queue set status = 'expired' where status = 'pending' and run_day < $1::date - $2::int", [now().toISOString().slice(0, 10), collection.queueExpiryDays]);
  const items = await db.query(
    `select q.*, s.domain, s.source, s.source_list_id, s.source_rank, s.rank_band from queue q join sites s using (site_id)
     where q.status = 'pending' and s.eligibility_status <> 'excluded' order by q.run_day, q.site_id, q.browser`);
  const sites = [...Map.groupBy(items, (i) => i.site_id).values()];
  const totals = { visits: 0, complete: 0, partial: 0, blocked: 0, failed: 0, unsupported: 0, robotsSkipped: 0, leftPending: 0 };

  const processSite = async (group) => {
    const { site_id: siteId, domain } = group[0];
    const skip = async (status, days) => {
      totals.robotsSkipped++;
      await db.tx(async (q) => {
        await q("update queue set status = 'skipped' where queue_id = any($1)", [group.map((g) => g.queue_id)]);
        await q("update sites set eligibility_status = $2, next_scan_at = $3 where site_id = $1 and eligibility_status <> 'excluded'", [siteId, status, addDays(now(), days)]);
      });
      log(`${domain}: skipped (robots.txt)`);
    };
    if (isExcluded(domain, config.exclusions)) {
      await db.query("update queue set status = 'cancelled' where queue_id = any($1)", [group.map((g) => g.queue_id)]);
      return;
    }
    const { origin, robots: answer } = await findOrigin(domain, robots.userAgent, fetchOptions);
    if (robots.respect && answer === "disallowed") return skip("robots_disallowed", config.cooldown.robotsDays);
    if (robots.respect && answer === "unavailable") return skip("cooldown", config.cooldown.failedDays);
    const statuses = [];
    for (const [i, item] of group.entries()) {
      if (i) await wait(collection.delayBetweenVisitsMs);
      const [current] = await db.query("select status from queue where queue_id = $1", [item.queue_id]);
      if (current.status !== "pending") continue; // Excluded while the job was running.
      await db.query("update queue set status = 'running' where queue_id = $1", [item.queue_id]);
      let result;
      let attempts = 0;
      do {
        if (attempts) await wait(collection.delayBetweenVisitsMs);
        attempts++;
        result = await visit(`${origin}/`, { ...config.visit, ...visitOptions, browser: item.browser });
      } while (attempts < collection.maxAttempts && result.scanStatus === "failed" && TRANSIENT.has(result.errorCode));
      if (result.errorCode === "browser_unavailable") throw new Error(`${item.browser} is not installed. Run: npx playwright install ${item.browser}`);
      await saveVisit(db, item, result, attempts);
      statuses.push(result.scanStatus);
      totals.visits++;
      totals[result.scanStatus]++;
      log(`${domain} in ${item.browser}: ${result.scanStatus}${result.errorCode ? ` (${result.errorCode})` : ""}`);
    }
    if (statuses.length) await updateSite(db, config, siteId, statuses, now());
  };

  let fatal = null;
  await Promise.all(Array.from({ length: Math.min(collection.concurrency, sites.length) }, async () => {
    // Stop starting new sites near the time limit. They stay queued for next time.
    while (sites.length && !fatal && Date.now() < deadline) {
      try { await processSite(sites.shift()); } catch (err) { fatal ||= err; }
    }
  }));
  if (fatal) throw fatal;
  totals.leftPending = sites.reduce((n, g) => n + g.length, 0);
  return totals;
}
