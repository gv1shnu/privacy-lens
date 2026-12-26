# Website Tracker and Cookie Observations

What a sample of websites loads, stores and asks for when a real browser opens the home page once. Each row comes from an actual visit. Nothing is estimated or filled in.

## This version

<!-- snapshot -->

## Files

| File | One row per |
|---|---|
| `website_scans.csv` | visit to one website in one browser |
| `tracker_observations.csv` | known provider endpoint that responded |
| `browser_signals.csv` | watched browser API that was called |
| `cookie_observations.csv` | cookie present at the end of the visit |
| `form_observations.csv` | kind of visible form field |
| `sites.csv` | website in the project |
| `scan_failures.csv` | visit that was not complete, with the reason |

Join the observation files to `website_scans.csv` on `scan_id`, and that file to `sites.csv` on `site_id`. `data_dictionary.json` describes every column. An empty cell means "not measured" or "does not apply". It never means zero.

## How a visit works

1. The scanner looks for the site at its plain name and then with `www`, over HTTPS first and HTTP second. It checks that the address is public and that `robots.txt` allows the home page.
2. It opens the page in a new, empty browser profile and waits for it to load, up to 30 seconds.
3. It watches for 5 more seconds, then records the evidence. It does not click, scroll, log in or answer consent banners.
4. The same site is visited separately in each enabled browser.

If a site refuses the visit, the visit is recorded as blocked. The scanner does not try to get around it.

## Scan status

| Status | Meaning |
|---|---|
| `complete` | The page loaded and all evidence was collected |
| `partial` | Some evidence is missing, so counts are lower bounds |
| `blocked` | The site refused the visit or showed a bot challenge |
| `failed` | The page could not be loaded |
| `unsupported` | The address was not a web page, or the browser was not available |

Use `complete` visits for comparisons. Blocked and failed visits have no measurements and no score.

## How websites are chosen

New sites are drawn at random from the Tranco list, five a day from each of four bands: 1 to 1,000, 1,001 to 10,000, 10,001 to 100,000 and 100,001 to 1,000,000. The draw is repeatable from the recorded list and seed. Sites are revisited about once a month, and a few reference sites about once a week. `visit_kind` and `source` say which is which.

**The sample is not representative of the web.** Equal numbers per band mean that very popular sites are heavily over-represented. Compare within a band, or weight the bands, before making a general statement. Rankings also contain names that are not websites and sites that are unsuitable for a teaching dataset. Names without a web address, and sites that Cloudflare's family DNS filter classes as adult or malicious, are replaced by the next name in the draw. That filter can make mistakes. Excluded sites and sites that disallow robots are left out, and sites that block automated visits have no measurements. Those sites may differ from the rest.

## What the measurements mean

**Trackers.** A row means that a host belonging to a known provider answered a request from the page. `category` is the typical purpose of that endpoint. It does not show what data was sent or how it was used. The provider list is small and hand-made, so a site with no matches can still have trackers. `other_third_party_host_count` counts the hosts that matched nothing.

**Browser signals.** A row means that a script called the API. These calls have ordinary uses, such as layout, charts and video. One call does not establish fingerprinting.

**Cookies.** Only flags and domains are published. Names and values are not. Browsers treat third-party cookies differently, and `cookie_policy` records which engine defaults were in force. In our tests, the WebKit build refused third-party cookies that Chromium and Firefox accepted. A difference between browsers can therefore come from the browser and not the site.

**SameSite.** Browsers report this flag differently when a site set nothing. Chromium values are exact. `none` in Firefox and `lax` in WebKit can also mean that nothing was set.

**Score.** `privacy_score` starts at 100 and subtracts points for the matched provider categories. It is a rough guide for teaching, not a legal or security rating. `score_version` changes when the formula does. Prefer the raw counts for analysis.

## Other limits

- Sites block the browsers differently. Automated Chromium names itself as headless and was refused more often than Firefox in the first collection. To compare browsers, use only sites that both of them completed.
- A complete visit can still be a blank or placeholder page. `page_text_length` helps to find these.
- One visit to one page is a snapshot. Ads and tests change from visit to visit.
- The network location of the scanner affects consent banners, ads and redirects.
- Requests made after the observation window, or only after consent, are not seen.
- An automated browser may be served a different page from a normal visitor.
- Server-side tracking cannot be seen from a browser.
- When comparing dates, check that `scanner_version` and `rule_version` are the same.

## Privacy

The visits use empty profiles and no personal data. Web addresses are reduced to the host. Cookie names, cookie values, page content and storage contents are not published, and long codes in host names are replaced with `redacted`.

## Source and removal

Sites are sampled from Tranco (https://tranco-list.eu). `source_list_id` identifies the list. Ranks are left out by default because some of the lists that Tranco combines have their own reuse terms. Please cite: Le Pochat et al., "Tranco: A Research-Oriented Top Sites Ranking Hardened Against Manipulation", NDSS 2019.

The scanner can be tried at https://privacy-lens-ggop.onrender.com. Site owners can ask in this dataset's Discussion tab for their site to be left out of future visits.
