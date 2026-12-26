// Empty when the backend serves this page; set in config.js when hosted elsewhere.
const API_BASE = window.PRIVACY_LENS_API_BASE || "";

const form = document.getElementById("searchForm");
const input = document.getElementById("searchInput");
const deepToggle = document.getElementById("deepToggle");
const browserSelect = document.getElementById("browserSelect");
const results = document.getElementById("results");

// Offer only the engines this server can really run.
fetch(`${API_BASE}/api/browsers`)
  .then((r) => r.json())
  .then(({ installed }) => {
    for (const name of installed) browserSelect.append(new Option({ chromium: "Chromium", firefox: "Firefox", webkit: "WebKit" }[name] || name, name));
    browserSelect.closest("label").hidden = !installed.length;
  })
  .catch(() => {});
deepToggle.addEventListener("change", () => { browserSelect.disabled = !deepToggle.checked; });

const CAT_LABELS = {
  advertising: "Advertising / retargeting",
  "session-replay": "Session recording",
  analytics: "Analytics",
  marketing: "Marketing",
  "ab-testing": "A/B testing",
  performance: "Performance / errors",
  security: "Security",
  consent: "Consent management",
  cdn: "CDN / assets",
};

form.addEventListener("submit", (e) => {
  e.preventDefault();
  run(input.value);
});

document.querySelectorAll(".chip").forEach((chip) =>
  chip.addEventListener("click", () => {
    input.value = chip.dataset.q;
    run(chip.dataset.q);
  })
);

function el(tag, cls, html) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (html != null) n.innerHTML = html;
  return n;
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

function message(html) {
  results.innerHTML = "";
  results.append(el("section", "card message", html));
}

const POLL_MS = 2000;
let current = 0; // Goes up with every new scan, so an older one stops updating the page.

async function api(path, options) {
  const r = await fetch(API_BASE + path, options);
  const data = await r.json();
  if (!data.ok) throw Object.assign(new Error(data.error || "Scan failed"), { answered: true });
  return data.scan;
}

async function run(value) {
  const q = (value || "").trim();
  if (!q) return;
  const mine = ++current;
  const body = { url: q };
  if (!deepToggle.checked) body.mode = "fast";
  else if (browserSelect.value) body.browser = browserSelect.value;
  progress(q, "Sending the request…");
  try {
    const scan = await api("/api/scans", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (mine !== current) return;
    // The address keeps the scan, so a refresh finds it again.
    history.replaceState(null, "", `#scan=${scan.id}`);
    await follow(scan, mine);
  } catch (err) {
    if (mine === current) showError(err);
  }
}

function progress(name, text) {
  message(
    `<p class="loading">Scanning <strong>${esc(name)}</strong></p>
     <p class="loading-sub">${esc(text)}</p>
     <div class="spinner"></div>`
  );
}

async function follow(scan, mine) {
  let shown = "";
  let misses = 0;
  while (mine === current) {
    if (scan.state === "done") return render(scan.result);
    if (scan.state === "failed") throw new Error(scan.error);
    const text = scan.state === "waiting"
      ? `Waiting. ${scan.ahead === 1 ? "1 scan is" : `${scan.ahead} scans are`} ahead of yours. Keep this page open.`
      : "Scanning now. This often takes 10 to 40 seconds, and longer for heavy pages.";
    if (text !== shown) progress(scan.label, text);
    shown = text;
    await new Promise((r) => setTimeout(r, POLL_MS));
    if (mine !== current) return;
    try {
      scan = await api(`/api/scans/${scan.id}`);
      misses = 0;
    } catch (err) {
      // A short network break should not lose the scan.
      if (err.answered || ++misses >= 10) throw err;
    }
  }
}

function showError(err) {
  message(
    `<p><strong>Couldn't scan that site.</strong></p>
     <p>${esc(err.message)}</p>
     <p class="loading-sub">Some sites block automated requests, or the URL may be unreachable.</p>`
  );
}

async function resume() {
  const id = location.hash.match(/^#scan=([\w-]+)$/)?.[1];
  if (!id) return;
  const mine = ++current;
  try {
    const scan = await api(`/api/scans/${id}`);
    if (mine !== current) return;
    input.value = scan.label;
    await follow(scan, mine);
  } catch (err) {
    if (mine === current) showError(err);
  }
}
resume();

function scoreColor(s) {
  if (s >= 70) return "var(--good)";
  if (s >= 40) return "var(--mid)";
  return "var(--bad)";
}

function render(res) {
  results.innerHTML = "";
  const card = el("section", "card site-report");
  const hasScore = Number.isFinite(res.privacyScore);
  const color = hasScore ? scoreColor(res.privacyScore) : "var(--mid)";
  const modeLabel = res.mode === "deep"
    ? `Deep scan · ${[res.browser, res.browserVersion].filter(Boolean).join(" ")}`
    : "Static scan";
  // Blocked and failed visits measured nothing, so they show no counts at all.
  const measured = Array.isArray(res.knownTrackers);

  const trackerCount = measured ? res.knownTrackers.length : 0;
  const adTrackers = (res.knownTrackers || []).filter((t) => t.category === "advertising").length;

  card.append(
    el(
      "div",
      "report-head",
      `<div>
         <h2 class="site-name">${esc(res.domain)}</h2>
         <p class="site-meta">${esc(modeLabel)}${measured ? ` · ${res.requestCount ?? res.resourceCount} requests` : ""} · ${res.tookMs ?? "?"} ms</p>
       </div>
       ${hasScore ? `<div class="score-ring" style="border-color:${color}" title="Heuristic score based on matched provider categories">
         <span class="score-value">${res.privacyScore}</span>
         <span class="score-label">/100</span>
       </div>` : `<span class="notice">No score</span>`}`
    )
  );

  if (res.scanStatus !== "complete") {
    card.append(el("p", "notice", `<strong>Scan status: ${esc(res.scanStatus || "unknown")}.</strong> ${esc(res.statusReason || "")} ${measured ? "The findings below may be incomplete." : "Nothing was measured, so there are no findings to show."} No score is available.`));
  }
  if (!measured) {
    results.append(card);
    return;
  }
  if (res.degraded) {
    card.append(el("p", "notice", esc(res.degraded)));
  }

  card.append(
    el(
      "p",
      "site-summary",
      `Found <strong>${trackerCount}</strong> matched provider rule${trackerCount === 1 ? "" : "s"}` +
        (adTrackers ? ` (<strong>${adTrackers}</strong> advertising)` : "") +
        `, <strong>${res.otherThirdParty.length}</strong> third-party host${res.otherThirdParty.length === 1 ? "" : "s"} contacted, ` +
        `${res.cookies ? `<strong>${res.cookies.length}</strong> cookie${res.cookies.length === 1 ? "" : "s"}` : "cookies not measured"}` +
        ((res.fingerprinting && res.fingerprinting.length)
          ? `, and <strong>${res.fingerprinting.length}</strong> browser API signal${res.fingerprinting.length === 1 ? "" : "s"}`
          : "") +
        `.`
    )
  );

  // Highlight: what the site actively learned about you in real time (deep scan only)
  if (res.fingerprinting && res.fingerprinting.length) {
    card.append(
      groupCard(
        "Observed browser API calls",
        "These calls can have ordinary uses and do not prove fingerprinting",
        res.fingerprinting.map((f) => `<li><strong>${esc(f)}</strong></li>`),
        "highlight full"
      )
    );
  }

  // What any page can read without asking, from the scan browser itself
  if (res.environment && Object.keys(res.environment).length) {
    const envRows = Object.entries(res.environment)
      .filter(([, v]) => v)
      .map(([k, v]) => `<li><span class="k">${esc(k)}</span><span class="v">${esc(v)}</span></li>`);
    card.append(groupCard("What a page can read from a browser", "These values come from the scanner's browser, not from yours", envRows, "env full"));
  }

  if (res.unsupportedSignals?.length) {
    card.append(el("p", "policy-link", `This browser does not offer ${res.unsupportedSignals.length} of the watched browser features, so calls to them could not be observed.`));
  }

  const grid = el("div", "category-grid");

  grid.append(
    groupCard(
      "Matched provider endpoints",
      "Database matches and typical purposes; actual data use is unverified",
      res.knownTrackers.map((t) => {
        const label = CAT_LABELS[t.category] || t.category;
        return `<li><span><strong>${esc(t.owner)}</strong> — ${esc(label)}<br>
                <span class="dim">${esc(t.collects)}</span></span></li>`;
      })
    )
  );

  grid.append(
    groupCard(
      "Requested form fields",
      "Data the page's forms ask you to enter",
      (res.dataFromYou || null)?.map(
        (d) => `<li><strong>${esc(d.label)}</strong> <span class="dim">(${esc(d.hint)})</span></li>`
      )
    )
  );

  grid.append(
    groupCard(
      "Cookies set",
      "Cookies present in the scan browser after loading the page",
      (res.cookies || null)?.slice(0, 40).map(
        (c) =>
          `<li>${esc(c.name)} <span class="dim">${c.thirdParty ? "third-party · " : ""}${c.persistent ? "persistent" : "session"}</span></li>`
      )
    )
  );

  if (res.storageKeys && res.storageKeys.length) {
    grid.append(
      groupCard(
        "Browser storage keys",
        "Data kept in localStorage / sessionStorage",
        res.storageKeys.slice(0, 40).map((k) => `<li>${esc(k)}</li>`)
      )
    );
  }

  grid.append(
    groupCard(
      "Other third-party hosts",
      "External domains contacted (not in the tracker database)",
      (res.otherThirdParty || []).slice(0, 40).map((h) => `<li>${esc(h)}</li>`)
    )
  );

  card.append(grid);
  card.append(
    el("p", "policy-link", `Scanned ${new Date(res.scannedAt).toLocaleString()} · status ${res.status || "?"}`)
  );

  results.append(card);
}

function groupCard(title, desc, items, extra = "") {
  // Null means the scan could not measure this, which is different from none.
  if (!items) {
    const unknown = el("div", `category empty ${extra}`);
    unknown.append(el("h3", null, esc(title)), el("p", "cat-desc", esc(desc)), el("p", "none", "Not measured"));
    return unknown;
  }
  const wrap = el("div", `category ${extra}` + (items.length ? "" : " empty"));
  wrap.append(el("h3", null, `${esc(title)}<span class="count">${items.length}</span>`));
  wrap.append(el("p", "cat-desc", esc(desc)));
  if (items.length) {
    wrap.append(el("ul", null, items.join("")));
  } else {
    wrap.append(el("p", "none", "None detected"));
  }
  return wrap;
}
