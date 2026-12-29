# API and hosting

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

A static scan reads the HTML in its own thread and gives up after 8 seconds.

## Network guard

People can type any address, and pages can load anything. All browser traffic therefore goes
through a local proxy that looks up each host, refuses private and reserved addresses, and
connects only to the address it checked. This covers redirects, page resources and changing DNS
answers. Visits also have time, size, connection and concurrency limits. In production, run the
server on a network without access to private systems as a second layer.

## Deploy the website

The `Dockerfile` works on Render and Railway. Both set `PORT`. It includes Chrome for the default
scan. Other engines are optional and need more memory:

```bash
docker build --build-arg PLAYWRIGHT_BROWSERS="firefox webkit" .
```

## PostgreSQL tests

```bash
TEST_DATABASE_URL=postgres://... node --test test/pipeline.test.js   # empties that database
```

Set `REQUIRE_BROWSERS=chromium,firefox,webkit` to fail the tests when a browser is missing.
