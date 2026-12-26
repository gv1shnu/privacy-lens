// Chooses which websites to visit each day.
import { Resolver } from "node:dns/promises";
import { unzipSync, strFromU8 } from "fflate";
import { parse } from "tldts";
import { safeFetch } from "../security/netguard.js";
import { insert } from "./db.js";
import { sha256, stableId, utcDay } from "./ids.js";

const TRANCO = "https://tranco-list.eu";

/** Fetch the current standard Tranco list through its documented download URLs. */
export async function fetchTrancoList(fetcher = safeFetch) {
  const options = { timeoutMs: 120000, maxBytes: 64 * 1024 * 1024, headers: { "user-agent": "privacy-lens dataset pipeline" } };
  const get = async (path) => {
    const res = await fetcher(TRANCO + path, options);
    if (res.status !== 200 || res.truncated) throw new Error(`Tranco request ${path} failed with status ${res.status}`);
    return res.body;
  };
  const listId = (await get("/top-1m-id")).toString("utf8").trim();
  if (!/^[A-Z0-9]{4,10}$/i.test(listId)) throw new Error("Tranco returned an unexpected list ID");
  const files = unzipSync(new Uint8Array(await get(`/download_daily/${listId}`)));
  const csv = strFromU8(Object.values(files)[0]);
  return { listId, retrievedAt: new Date(), sha256: sha256(csv), entries: parseList(csv) };
}

export function parseList(csv) {
  const entries = [];
  for (const line of csv.split("\n")) {
    const comma = line.indexOf(",");
    if (comma < 1) continue;
    const rank = Number(line.slice(0, comma));
    if (Number.isInteger(rank) && rank > 0) entries.push({ rank, domain: line.slice(comma + 1).trim() });
  }
  if (!entries.length) throw new Error("The ranking list is empty");
  return entries;
}

/** Returns the registrable domain, or null for anything that is not one website. */
export function normalizeDomain(value) {
  const name = String(value || "").trim().toLowerCase().replace(/\.$/, "");
  const p = parse(name, { allowPrivateDomains: false });
  if (p.isIp || !p.isIcann || !p.domain || p.domain !== name || !/^[a-z0-9.-]+$/.test(name)) return null;
  return name;
}

export function isExcluded(domain, exclusions) {
  return exclusions.some((e) => (e.startsWith(".") ? domain.endsWith(e) : domain === e || domain.endsWith("." + e)));
}

/**
 * Rankings count DNS traffic, so they hold many names that are not websites, and
 * they include adult and malicious sites. Cloudflare's public family resolver
 * answers both questions: 0.0.0.0 means filtered, and no address means no website.
 */
export async function createNameCheck({ servers, testDomain }, resolver = new Resolver({ timeout: 4000, tries: 2 })) {
  resolver.setServers(servers);
  const addresses = async (host) => {
    try { return await resolver.resolve4(host); } catch { return []; }
  };
  // Without this test, a network fault would look like a list of dead websites,
  // and a resolver without the filter would let everything through.
  if (!(await addresses("example.com")).length) throw new Error("The DNS filter cannot be reached");
  if (!(await addresses(testDomain)).includes("0.0.0.0")) throw new Error("The DNS filter is not filtering");
  return async (domain) => {
    for (const host of [domain, `www.${domain}`]) {
      const found = await addresses(host);
      if (found.length) return found.includes("0.0.0.0") ? "filtered" : "ok";
    }
    return "no_address";
  };
}

/**
 * Stratified random sample. Each domain's position in the draw is a hash of the
 * seed and its name, so the same list, seed and history always give the same sites.
 */
export async function sampleBands(entries, { bands, seed, isEligible }) {
  const selected = [];
  const taken = new Set();
  for (const band of bands) {
    const draw = entries.filter((e) => e.rank >= band.from && e.rank <= band.to)
      .map((e) => ({ ...e, order: sha256(`${seed}|${band.name}|${e.domain}`) }))
      .sort((a, b) => (a.order < b.order ? -1 : 1));
    let count = 0;
    for (const { rank, domain: raw } of draw) {
      if (count >= band.count) break;
      const domain = normalizeDomain(raw);
      if (!domain || taken.has(domain)) continue;
      taken.add(domain);
      if (!(await isEligible(domain))) continue;
      selected.push({ domain, rank, band: band.name });
      count++;
    }
  }
  return selected;
}

async function enqueue(query, { runDay, siteId, kind, browsers, now }) {
  let added = 0;
  for (const browser of browsers) {
    const rows = await insert(query, "queue", {
      queue_id: stableId("queue", runDay, siteId, browser), run_day: runDay, site_id: siteId, browser, kind, selected_at: now,
    }, "on conflict do nothing returning queue_id");
    added += rows.length;
  }
  return added;
}

async function addSite(query, { domain, source, now, listId = null, rank = null, band = null }) {
  const siteId = stableId("site", domain);
  await insert(query, "sites", {
    site_id: siteId, domain, source, source_list_id: listId, source_rank: rank, rank_band: band, first_discovered_at: now,
  }, "on conflict do nothing");
  return siteId;
}

/** Add named sites by hand, for a trial batch. */
export async function enqueueManual(db, config, domains, now = new Date()) {
  let queued = 0;
  for (const value of domains) {
    const domain = normalizeDomain(value);
    if (!domain) throw new Error(`Not a registrable domain: ${value}`);
    if (isExcluded(domain, config.exclusions)) throw new Error(`Excluded by configuration: ${domain}`);
    queued += await db.tx(async (q) => {
      const siteId = await addSite(q, { domain, source: "manual", now });
      const [site] = await q("select eligibility_status from sites where site_id = $1", [siteId]);
      if (site.eligibility_status === "excluded") throw new Error(`Excluded: ${domain}`);
      return enqueue(q, { runDay: utcDay(now), siteId, kind: "manual", browsers: config.browsers, now });
    });
  }
  return queued;
}

/**
 * Fill today's queue. Running it again on the same day adds nothing, because the
 * day's selection is stored in the same transaction as its queue rows.
 */
export async function selectSites(db, config, { now = new Date(), fetchList = fetchTrancoList, nameCheck = createNameCheck } = {}) {
  const runDay = utcDay(now);
  const summary = { runDay, discovered: 0, revisited: 0, reference: 0, alreadySelected: false };
  const [already] = await db.query("select 1 from selections where run_day = $1", [runDay]);
  const wantsDiscovery = config.discovery.enabled && !already;
  summary.alreadySelected = Boolean(already);
  let list = null, picks = [], seed;
  if (wantsDiscovery) {
    // Revisits should not wait for the ranking service. The day stays open, so a
    // later run can still discover sites.
    try {
      const ranking = await fetchList();
      seed = config.discovery.seed || `${runDay}:${ranking.listId}`;
      const known = new Set((await db.query("select domain from sites")).map((r) => r.domain));
      const check = config.discovery.nameCheck.enabled ? await nameCheck(config.discovery.nameCheck) : async () => "ok";
      summary.skipped = { filtered: 0, no_address: 0 };
      picks = await sampleBands(ranking.entries, {
        bands: config.discovery.bands, seed,
        isEligible: async (d) => {
          if (known.has(d) || isExcluded(d, config.exclusions)) return false;
          const answer = await check(d);
          if (answer !== "ok") summary.skipped[answer]++;
          return answer === "ok";
        },
      });
      list = ranking;
    } catch (err) { summary.discoveryError = err.message; }
  }

  await db.tx(async (q) => {
    if (list) {
      await insert(q, "selections", {
        run_day: runDay, source_list_id: list.listId, list_retrieved_at: list.retrievedAt, list_sha256: list.sha256, seed, selected_at: now,
      });
      for (const pick of picks) {
        const siteId = await addSite(q, { domain: pick.domain, source: "tranco", now, listId: list.listId, rank: pick.rank, band: pick.band });
        await enqueue(q, { runDay, siteId, kind: "discovery", browsers: config.browsers, now });
      }
      summary.discovered = picks.length;
    }

    for (const value of config.reference.sites) {
      const domain = normalizeDomain(value);
      if (!domain || isExcluded(domain, config.exclusions)) continue;
      const siteId = await addSite(q, { domain, source: "reference", now });
      const [due] = await q(
        `select 1 from sites where site_id = $1 and eligibility_status in ('eligible', 'cooldown', 'robots_disallowed') and (next_scan_at is null or next_scan_at <= $2)
         and not exists (select 1 from queue where queue.site_id = sites.site_id and queue.status in ('pending', 'running'))`, [siteId, now]);
      if (due && await enqueue(q, { runDay, siteId, kind: "reference", browsers: config.browsers, now })) summary.reference++;
    }

    // The daily limit counts sites already queued today, so reruns cannot exceed it.
    const [{ n }] = await q("select count(distinct site_id)::int as n from queue where run_day = $1 and kind = 'revisit'", [runDay]);
    const due = await q(
      `select site_id, domain from sites
       where source <> 'reference' and eligibility_status in ('eligible', 'cooldown', 'robots_disallowed') and next_scan_at <= $1
         and not exists (select 1 from queue where queue.site_id = sites.site_id and (queue.run_day = $2 or queue.status in ('pending', 'running')))
       order by next_scan_at, site_id limit $3`, [now, runDay, Math.max(0, config.revisit.dailyLimit - n)]);
    for (const site of due) {
      if (isExcluded(site.domain, config.exclusions)) continue;
      await enqueue(q, { runDay, siteId: site.site_id, kind: "revisit", browsers: config.browsers, now });
      summary.revisited++;
    }
  });
  return summary;
}

/** Stop all future visits to a site. Measurements already taken are kept. */
export async function excludeSite(db, value, now = new Date()) {
  const domain = normalizeDomain(value);
  if (!domain) throw new Error(`Not a registrable domain: ${value}`);
  return db.tx(async (q) => {
    const siteId = await addSite(q, { domain, source: "manual", now });
    await q("update sites set eligibility_status = 'excluded', next_scan_at = null where site_id = $1", [siteId]);
    await q("update queue set status = 'cancelled' where site_id = $1 and status in ('pending', 'running')", [siteId]);
    return domain;
  });
}
