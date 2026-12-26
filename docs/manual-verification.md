# Manual checks

Use these after changing the scanner, and before the first public release of the dataset.
The automated tests use local pages. These checks compare the scanner with real sites.

1. **A plain site.** Run `npm run pipeline -- compare example.com`. Expect `complete` in every browser, with no trackers, cookies or signals.
2. **A site with analytics.** Pick one you know. Run `npm run pipeline -- visit <site> --browser chromium`. Open the site in a private Chrome window with the developer tools open before it loads.
   - In **Network**, find each reported `sample` host and check that it answered.
   - In **Application > Cookies**, compare domains and flags. Do not accept the consent banner, because the scanner does not.
   - Small differences are normal, since ads change between visits. A host that never appears in several tries is a false result.
3. **A blocked site.** Find one that refuses the scanner. Expect `blocked` or `failed`, no score and no counts.
4. **A form.** Scan a contact page. Each reported field must be visible on the page.
5. **Three browsers.** Compare one site with embedded videos or ads. Expect WebKit to show fewer third-party cookies.
6. **The dataset.** Run `npm run pipeline -- batch` with three sites. Open `exports/kaggle/website_scans.csv` and check one row against its tracker and cookie rows.

Write down the date, site, browser, expected result and actual result. If something is wrong, add a
local page that shows the problem to `test/fixtures/site.js` and fix it with a test.
