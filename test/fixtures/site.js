// A small fake internet on loopback. Hostnames resolve to a public-looking
// address through a stub resolver, so the real address checks stay in force, and
// approved connections are dialled to local servers. No test touches a real site.
import http from "node:http";
import net from "node:net";
import https from "node:https";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const html = (body, head = "") => ({ body: `<!doctype html><html><head><title>Fixture</title>${head}</head><body>${body}<p>${"Ordinary page text. ".repeat(25)}</p></body></html>` });
const SITE = "shop.example.co.in";

const PAGES = {
  "/clean": html("<h1>Clean</h1>"),
  "/one-api": html("", "<script>void navigator.platform</script>"),
  "/canvas-draw": html("<canvas id=c></canvas><script>const x=document.getElementById('c').getContext('2d');x.fillRect(0,0,9,9)</script>"),
  "/canvas-export": html("<canvas id=c></canvas><script>document.getElementById('c').toDataURL()</script>"),
  "/analytics": html("", '<script src="https://www.google-analytics.com/analytics.js"></script>'),
  "/tracker-in-query": html('<img src="https://img.other.co.in/p.png?next=https://google-analytics.com/collect">'),
  "/cookie": { ...html("cookie"), headers: { "set-cookie": "sid=SECRETVALUE; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600" } },
  "/plain-cookie": { ...html("cookie"), headers: { "set-cookie": "sid=SECRETVALUE; Path=/" } },
  "/embedded-cookie": html('<iframe src="https://frame.widgets.example.net/frame"></iframe>'),
  "/other-co-in": html('<img src="https://ads.other.co.in/p.png"><img src="https://cdn.example.co.in/p.png">'),
  "/forms": html(`<input type=hidden name=phone><input style="display:none" name=email type=email>
    <input name=hotel><input name=scorecard><input name=city_from><input name=file_name>
    <label for=e>Email address</label><input id=e type=email><input autocomplete=cc-number>`),
  "/blocked": { status: 403, ...html("no", "") },
  "/challenge": { body: "<title>Just a moment...</title>" },
  "/challenge-200": { body: "<title>Client Challenge</title>Enter the characters seen in the image below" },
  "/captcha-text": { body: "<title>Shop</title>Please solve the CAPTCHA to go on" },
  "/maybe-challenge": { body: '<title>Shop</title><iframe src="https://challenges.cloudflare.com/x"></iframe>' },
  "/error": { status: 503, ...html("down") },
  "/pdf": { body: "{}", type: "application/json" },
  "/redirect-private": { status: 302, headers: { location: "http://internal.example.net/admin" } },
  "/redirect-metadata": { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } },
  "/private-subresource": html('<img src="http://127.0.0.1/secret.png"><img src="https://internal.example.net/x.png"><img src="http://[::1]/x.png">'),
  "/broken-host": html('<video src="https://broken.example.net/v.mp4"></video><img src="https://broken.example.org/p.png">'),
  "/unsupported-api": html("", "<script>navigator.getBattery&&navigator.getBattery();void navigator.deviceMemory</script>"),
  "/third-party-script": html("", '<script src="https://cdn.widgets.example.net/probe.js"></script>'),
  "/hang": "hang",
  "/slow-image": html('<img src="/hang">'),
};

export async function startFixture() {
  const dir = mkdtempSync(join(tmpdir(), "pl-cert-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=fixture",
    "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem")], { stdio: "ignore" });
  const tls = { key: readFileSync(join(dir, "k.pem")), cert: readFileSync(join(dir, "c.pem")) };
  rmSync(dir, { recursive: true });

  const hits = [];
  const handler = (req, res) => {
    const host = req.headers.host;
    const path = req.url.split("?")[0];
    hits.push(host + path);
    const send = ({ status = 200, body = "", type = "text/html; charset=utf-8", headers = {} }) => {
      res.writeHead(status, { "content-type": type, ...headers });
      res.end(body);
    };
    if (path.endsWith(".png")) return send({ type: "image/png", body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64") });
    if (path === "/analytics.js") return send({ type: "text/javascript", body: "window.ga=1" });
    if (path === "/probe.js") return send({ type: "text/javascript", body: "(function readScreen(){ return screen.width })()" });
    if (path === "/frame") return send({ body: "frame", headers: { "set-cookie": "third=SECRETVALUE; Path=/; Secure; SameSite=None" } });
    if (path === "/robots.txt") return send({ type: "text/plain", body: host.startsWith("private.") ? "User-agent: *\nDisallow: /" : "User-agent: *\nAllow: /" });
    const page = PAGES[path];
    if (page === "hang") return;
    if (path === "/" ) return send(PAGES["/analytics"]);
    return send(page || { status: 404, body: "not found" });
  };
  // Accepts a connection and drops it before the TLS handshake finishes.
  const dropper = net.createServer((c) => c.on("error", () => {}).once("data", () => c.destroy()));
  const servers = [http.createServer(handler), https.createServer(tls, handler), dropper];
  await Promise.all(servers.map((s) => new Promise((r) => s.listen(0, "127.0.0.1", r))));
  const [plain, secure, dropped] = servers.map((s) => s.address().port);

  return {
    hits,
    url: (path) => `https://${SITE}${path}`,
    guardOptions: {
      lookup: async (h) => {
        if (h.includes("missing.")) return [];
        if (/^(apexdown|onlyhttp)\./.test(h)) return [{ address: h.startsWith("apex") ? "93.184.215.99" : "93.184.215.98" }];
        if (h.startsWith("broken.")) return [{ address: "93.184.215.99" }];
        return [{ address: h.startsWith("internal.") ? "10.0.0.5" : "93.184.215.14" }];
      },
      dial: (ip, port) => ({ host: "127.0.0.1", port: ip.endsWith(".99") || (ip.endsWith(".98") && port === 443) ? dropped : port === 443 ? secure : plain }),
    },
    contextOptions: { ignoreHTTPSErrors: true },
    close: () => Promise.all(servers.map((s) => { s.closeAllConnections?.(); return new Promise((r) => s.close(r)); })),
  };
}
