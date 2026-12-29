# Privacy Lens

![Node.js](https://img.shields.io/badge/node.js-22.12%2B-5FA04E)
![Express](https://img.shields.io/badge/express-4-404040)
![Browsers](https://img.shields.io/badge/browsers-Puppeteer%20%2B%20Playwright-2EAD33)
![PostgreSQL](https://img.shields.io/badge/postgres-PGlite-4169E1)
![Docker](https://img.shields.io/badge/docker-ready-2496ED)
![Dataset](https://img.shields.io/badge/dataset-Kaggle-20BEFF)

See what a website loads and asks for when you open it: third-party services, cookies,
browser features its scripts use, and the personal details its forms ask for.

**[Try it live](https://www.vishnugandarapu.in/privacy-lens/)** ·
**[Dataset on Kaggle](https://www.kaggle.com/datasets/chaotickaggler/website-privacy-observations)**

The live scanner runs on a small free server, so the first scan can take a minute to start.

![A scan result in Privacy Lens](docs/screenshot.png)

It is a teaching project on data privacy and databases. The same scanner also visits a small
sample of websites every day and publishes what it saw as an open dataset.

## Run it

Needs Node 22.12 or newer.

```bash
git clone https://github.com/gv1shnu/privacy-lens.git
cd privacy-lens
npm install      # also downloads Chrome
npm start        # http://localhost:3000
```

To compare Chromium, Firefox and WebKit, install them once:

```bash
npx playwright install chromium firefox webkit     # on Linux, add --with-deps
npm run pipeline -- compare example.com
```

## How it works

1. A real browser opens the page once, in an empty profile, and waits a few seconds.
2. The scanner notes which hosts answered, which cookies were set, which browser features scripts used, and which form fields are visible.
3. Hosts are matched against a small list of known providers in `data/trackers.json`.
4. A complete visit gets a rough score. A blocked or partial visit gets none. "Not measured" is never shown as zero.

```
server.js ─┬─ deepscan.js   Puppeteer visit (default)
           ├─ scanner.js    static scan, first HTML only
           └─ visit.js      Playwright visit ── browsers/    Chromium, Firefox, WebKit
                                             ├─ collectors/  network, cookies, signals, forms
                                             └─ security/    network guard

pipeline/  discovery ─► queue ─► collect ─► PostgreSQL ─► export ─► validate ─► publish
```

People can type any address, so all browser traffic goes through a local proxy that refuses
private network addresses, including after redirects and DNS changes.

## Privacy

Cookie values are dropped as soon as they are read. The dataset also leaves out cookie names, full
addresses, page text and storage contents. The scanner does not log in, answer consent banners,
solve challenges or hide that it is automated.

## Known limits

- One visit shows one moment, from one place, before any consent choice.
- The provider list is small, so "no known trackers" does not mean "no trackers".
- A matched host shows that a service answered, not what data it received or why.
- A single browser API call does not prove fingerprinting.
- Some sites block automated visits, and an unusual block page may be missed.
- Heavy pages can fall back to a static scan on the live site.
- The score is a rough guide, not a legal or security rating.

## Tests

```bash
npm test
```

Tests use local pages and never visit a real site. They need `openssl`. Browsers that are not
installed are skipped.

## More

- [API and hosting](docs/api-and-hosting.md): requests, results and Docker
- [Running the dataset pipeline](docs/dataset-pipeline.md): commands, settings and scheduled publishing
- [Dataset methodology](docs/dataset-methodology.md): how sites are chosen and what each column means
- [Manual checks](docs/manual-verification.md): how to confirm results by hand

## Licence

The code is under the [MIT licence](LICENSE). The dataset is under [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/).
