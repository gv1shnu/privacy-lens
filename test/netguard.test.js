import test from "node:test";
import assert from "node:assert/strict";
import { isPublicAddress, resolvePublic, assertScannableUrl, startGuard } from "../security/netguard.js";

test("only global unicast addresses are public", () => {
  for (const ip of ["8.8.8.8", "93.184.215.14", "2606:4700::1111", "::ffff:8.8.8.8"]) assert.equal(isPublicAddress(ip), true, ip);
  for (const ip of [
    "0.0.0.0", "10.1.2.3", "100.64.0.1", "127.0.0.1", "169.254.169.254", "172.16.0.1", "192.168.1.1", "192.0.2.1",
    "198.18.0.1", "224.0.0.1", "255.255.255.255", "::", "::1", "fe80::1", "fc00::1", "fd12::1", "ff02::1",
    "::ffff:127.0.0.1", "::ffff:10.0.0.1", "64:ff9b::7f00:1", "2002:7f00:1::", "2001:db8::1", "4000::1", "nonsense",
  ]) assert.equal(isPublicAddress(ip), false, ip);
});

test("unusual spellings of loopback are normalized before the check", async () => {
  for (const u of ["http://2130706433/", "http://0x7f.1/", "http://127.1/", "http://[::ffff:127.0.0.1]/", "http://localhost./"]) {
    await assert.rejects(resolvePublic(new URL(u).hostname), (e) => e.code === "prohibited_address", u);
  }
});

test("a host is refused when any of its addresses is private", async () => {
  const lookup = async () => [{ address: "8.8.8.8" }, { address: "10.0.0.1" }];
  await assert.rejects(resolvePublic("mixed.example.com", { lookup }), (e) => e.code === "prohibited_address");
});

test("only plain web URLs on web ports are scannable", () => {
  assert.equal(assertScannableUrl("https://example.com/").hostname, "example.com");
  for (const u of ["file:///etc/passwd", "ftp://example.com", "https://user:pw@example.com", "http://example.com:22"]) assert.throws(() => assertScannableUrl(u), u);
});

test("the guard dials the address it checked, so a rebinding answer is never used", async () => {
  const answers = ["93.184.215.14", "127.0.0.1"];
  const dialled = [];
  const guard = await startGuard({
    lookup: async () => [{ address: answers.shift() || "127.0.0.1" }],
    dial: (ip) => { dialled.push(ip); return { host: "127.0.0.1", port: 1 }; },
  });
  const http = await import("node:http");
  const get = () => new Promise((resolve) => http.get({ host: "127.0.0.1", port: new URL(guard.url).port, path: "http://rebind.example.com/", headers: { host: "rebind.example.com" } }, (res) => { res.resume(); resolve(res.headers["x-privacy-lens-guard"]); }));
  assert.equal(await get(), "connection_error"); // the checked address, dialled once
  assert.equal(await get(), "prohibited_address"); // the second answer is private
  assert.deepEqual(dialled, ["93.184.215.14"]);
  assert.equal(guard.reached("rebind.example.com"), false);
  await guard.close();
});
