# Privacy Lens

![Node.js](https://img.shields.io/badge/node.js-22.12%2B-5FA04E)
![Express](https://img.shields.io/badge/express-4-404040)
![Browsers](https://img.shields.io/badge/browsers-Puppeteer%20%2B%20Playwright-2EAD33)
![PostgreSQL](https://img.shields.io/badge/postgres-PGlite-4169E1)
![Docker](https://img.shields.io/badge/docker-ready-2496ED)
![Dataset](https://img.shields.io/badge/dataset-Kaggle-20BEFF)

Enter a website and see what one browser visit observed: third-party services, cookies,
browser features that scripts used, and the personal details its forms ask for.

It is a teaching project on **data privacy** and **databases**. It can also collect these
observations every day and prepare them as a Kaggle dataset.

- [Dataset methodology](docs/dataset-methodology.md): how sites are chosen, what each number means, and its limits
- [Manual checks](docs/manual-verification.md): how to confirm the results by hand

## Quick start

Needs Node 22.12 or newer.

```bash
npm install                                        # also downloads Chrome for Puppeteer
npx playwright install chromium firefox webkit     # optional, for the browser menu and the dataset
npm start                                          # http://localhost:3000
```

On Linux, add `--with-deps` to the Playwright command to install system libraries.

## Scan modes

| Mode | Request | What it sees |
|---|---|---|
| Deep scan (default) | `/api/scan?url=example.com` | One visit in Chrome through Puppeteer |
| Chosen browser | `/api/scan?url=example.com&browser=firefox` | One visit in Chromium, Firefox or WebKit through Playwright |
| Static scan | `/api/scan?url=example.com&mode=fast` | Only the first HTML. Always reported as `partial` |

These requests wait for the result, and are refused while other scans are running or waiting.

The page uses a queue instead. `POST /api/scans` with `{"url": "example.com"}` (and optionally `mode` or
`browser`) answers at once with an id, and `GET /api/scans/<id>` says `waiting`, `scanning`, `done` or
`failed`. The page keeps the id in its address, so a refresh finds the scan again. Two people who ask for
the same scan at the same time share one visit. Up to 30 scans can wait. Results stay in memory for about
30 minutes and are lost when the server restarts.

`/api/browsers` lists the engines installed on the server. If the default deep scan cannot
start a browser, the server returns a static scan and says so.

Every result has a status: `complete`, `partial`, `blocked`, `failed` or `unsupported`.
Only complete browser visits get a score. A value of `null` means "not measured" and never "none".

### Compare browsers

```bash
npm run pipeline -- compare example.com
npm run pipeline -- visit example.com --browser firefox
```

Engines have different cookie rules and features, so their results are kept apart. A difference
can come from the browser and not from the site.

## How it works

```
server.js ─┬─ deepscan.js   Puppeteer visit
           ├─ scanner.js    static scan
           └─ visit.js      Playwright visit ── browsers/    one adapter for three engines
                                             ├─ collectors/  network, cookies, signals, forms
                                             └─ security/    network guard

pipeline/  discovery ─► queue ─► collect ─► PostgreSQL ─► export ─► validate ─► publish
```

| Path | Purpose |
|---|---|
| `data/trackers.json` | Provider rules: host, optional path, owner, typical purpose |
| `domains.js`, `fields.js`, `status.js` | Site boundaries, form field rules, visit outcomes |
| `schemas/` | Column definitions. The export, data dictionary and validation all use them |
| `config/` | Pipeline settings, excluded sites, Kaggle details |

A new engine needs an adapter with `isInstalled` and `openVisit`, added in `browsers/index.js`.

### Network guard

People can type any address, and pages can load anything. All browser traffic therefore goes
through a local proxy that looks up each host, refuses private and reserved addresses, and
connects only to the address it checked. This covers redirects, page resources and changing DNS
answers. Visits also have time, size, connection and concurrency limits. In production, run the
server on a network without access to private systems as a second layer.

## Dataset pipeline

### Try a small batch without publishing

```bash
npm run pipeline -- batch example.com wikipedia.org
```

This visits both sites in the configured browsers, stores the results in `.data/`, writes
`exports/kaggle/` and validates it. `batch` cannot publish.

### Commands

| Command | Does |
|---|---|
| `discover` | Fills today's queue. Repeating it on the same day adds nothing |
| `scan` | Visits everything in the queue |
| `export`, `validate` | Writes and checks `exports/kaggle/` |
| `publish` | Dry run. Shows the version notes |
| `details` | Updates the text and cover image on Kaggle. Uploads no data |
| `run` | All of the above in order |
| `exclude example.com` | Never visits that site again |
| `status` | Shows the queue, recent runs and publications |

Run them as `npm run pipeline -- <command>`.

### Settings

`config/pipeline.json` holds the defaults:

- `browsers`: `chromium` and `firefox`. Add `webkit` if you want it.
- `discovery.bands`: 5 new sites a day from each of four Tranco rank bands. `discovery.seed` fixes the draw. If it is empty, the seed is the date and list ID, and it is stored.
- `discovery.nameCheck`: skips names without a website, and adult or malicious sites, using Cloudflare's public family DNS filter.
- `revisit`: up to 10 due sites a day, each about once every 30 days.
- `reference`: a few sites visited weekly. Changes there help to spot scanner problems.
- `collection`, `cooldown`: concurrency, delay, attempts and waiting times after failures. Blocked sites are not retried. They rest for 90 days and are dropped after a second block.
- `robots`: sites whose `robots.txt` disallows the home page are skipped.
- `export.publishSourceRank`: off. Some lists inside Tranco have their own reuse terms, so check them before you publish ranks.
- `validation`: limits for sudden changes.

`config/exclusions.txt` lists sites and suffixes that are never visited.

### Storage

History is stored in PostgreSQL. The data is relational, and a run needs transactions and a lock
so that repeating it cannot create duplicates. Any hosted PostgreSQL works. A GitHub runner's disk
is deleted after each job, so the pipeline refuses to run in CI without `DATABASE_URL`.

Without `DATABASE_URL`, a local database is kept in `.data/`. Do not run two commands on it at once.

Tables are created automatically. Old visits are never changed or deleted. Back up the database,
because it is the only complete copy of the history.

### Dataset files

`website_scans`, `tracker_observations`, `browser_signals`, `cookie_observations`,
`form_observations`, `sites` and `scan_failures`, all as CSV, with `data_dictionary.json`.
Columns are described in the [schemas](schemas) and in the data dictionary.

### Validation

`validate` reads the exported files back. These problems stop publication:

- wrong columns, types or required values, duplicate IDs or visits, broken links between tables
- a score on a visit that was not complete, or numbers for something that was not measured
- counts that do not equal the evidence rows, or a match that its evidence does not support
- tokens, email addresses, query strings or long codes in host names
- a published visit that is missing or changed
- a very large drop in trackers or cookies, or nearly all visits failing

Smaller changes give a warning. After a failure nothing is uploaded, the last version stays on
Kaggle, the run is marked `awaiting_review`, and the report is kept in the `runs` table.

## Scheduled publishing

`.github/workflows/dataset.yml` can run daily at 08:47 in India, with a second try at 12:17 in
case GitHub skipped the first. It does nothing on the schedule until you turn it on.

1. Create a PostgreSQL database. Add its address as the repository **secret** `DATABASE_URL`.
2. On Kaggle, create an API token. Add it as the **secret** `KAGGLE_API_TOKEN`.
3. Add the repository **variable** `KAGGLE_OWNER` with your Kaggle username.
4. Review the title, licence and slug under `kaggle` in `config/pipeline.json`.
5. In Actions, run **Dataset** by hand with both boxes off. This collects and validates only.
6. Set the variable `PUBLISH_ENABLED` to `true`. Run it again with **publish** and **create** on. This creates a **private** dataset.
7. Review it on Kaggle. Then set the variable `DATASET_SCHEDULE_ENABLED` to `true`.

Every upload also refreshes the text and file descriptions on the Kaggle page. To refresh them and
the cover image without new data, run **Dataset** with only **details** on. Visibility stays as it is.
Kaggle accepts column descriptions this way but does not show them (tested in December 2026). Enter
those on the page: open a file, then the pencil next to **About this file**.

To stop uploads, delete `PUBLISH_ENABLED`. To stop everything, delete `DATASET_SCHEDULE_ENABLED`.

GitHub runs schedules only from the default branch, sometimes late, and may pause them in a public
repository after 60 days without activity.

**Going public** is a separate step that no schedule can take. Use the dataset's settings page on
Kaggle, or run `export` and then:

```bash
KAGGLE_RELEASE_PUBLIC=true npm run pipeline -- release --confirm OWNER/SLUG
```

### Environment variables

| Name | Used for |
|---|---|
| `DATABASE_URL` | PostgreSQL address (secret) |
| `KAGGLE_API_TOKEN` | Kaggle upload (secret) |
| `KAGGLE_OWNER`, `KAGGLE_DATASET_SLUG` | Dataset address |
| `PUBLISH_ENABLED` | Must be `true` for any upload |
| `DATASET_SCHEDULE_ENABLED` | Repository variable that turns the schedule on |
| `KAGGLE_RELEASE_PUBLIC` | Must be `true` for `release` |
| `PIPELINE_BROWSERS` | For example `chromium,firefox,webkit` |
| `DISCOVERY_SEED` | Fixed sampling seed |
| `KAGGLE_CLI` | Path of the Kaggle program, if it is not `kaggle` |
| `PORT`, `MAX_ACTIVE_SCANS` | Web server port and simultaneous scans (default 2, or 1 on a small server) |
| `SCAN_MEMORY_LIMIT_MB` | A scan that passes this ends early and falls back to a static scan. Set from the server's own limit by default |
| `CHROMIUM_SANDBOX` | `0` turns Chromium's sandbox off where the system does not allow it |

Keep secrets out of the repository. The browsers are started without them.

## Privacy

Each visit uses an empty browser profile. Cookie values are dropped as soon as they are read.
The dataset also leaves out cookie names, full addresses, page text and storage contents.
The scanner does not log in, answer consent banners, solve challenges or hide that it is automated.

## Limits

- One visit shows one moment, from one place, before any consent choice.
- The provider list is small, so "no known trackers" does not mean "no trackers".
- A matched host shows that a service answered, not what data it received or why.
- A single browser API call does not establish fingerprinting.
- Bot challenges are recognized from clear signs only. An unusual one may be missed or only suspected.
- The daily sample has equal numbers per rank band and does not represent the whole web.
- The score is a rough guide, not a legal or security rating.

## Tests

```bash
npm test
TEST_DATABASE_URL=postgres://... node --test test/pipeline.test.js   # empties that database
```

Tests use local pages and a fake Kaggle program. They never visit a real site. They need `openssl`.
Browsers that are not installed are skipped, unless `REQUIRE_BROWSERS=chromium,firefox,webkit` is set.

## Deploy the website

The `Dockerfile` works on Render and Railway. Both set `PORT`. It includes Chrome for the default
scan. Other engines are optional and need more memory:

```bash
docker build --build-arg PLAYWRIGHT_BROWSERS="firefox webkit" .
```

## Troubleshooting

| Problem | Try |
|---|---|
| `browser_unavailable` | `npx playwright install firefox` (or the engine you need) |
| A browser does not start on Linux | `npx playwright install --with-deps` |
| Chromium reports a sandbox error | Run as an ordinary user, or allow unprivileged user namespaces. `CHROMIUM_SANDBOX=0` is the last resort |
| The browser menu is missing | No Playwright engine is installed on the server |
| `Another pipeline job is running` | Wait for the other job |
| `DATABASE_URL is not set` in Actions | Add the secret |
| Publishing says the dataset was not found | Run once with **create**, or check `KAGGLE_OWNER` and the token |
| The run is `awaiting_review` | Run `npm run pipeline -- validate` and read the blockers |

## Screenshots

<img width="1888" height="1432" alt="image" src="https://github.com/user-attachments/assets/e5ec63c4-49fc-43ba-a176-dbe2053bbb1e" />
