import { getDomain } from "tldts";
import { isIP } from "node:net";

export function rootDomain(hostname) {
  const host = String(hostname).toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (isIP(host)) return host;
  return getDomain(host, { allowPrivateDomains: true }) || host;
}

export function isThirdParty(host, pageHost) {
  return rootDomain(host.replace(/^\./, "")) !== rootDomain(pageHost);
}

// Rules may contain a hostname and an explicit path, such as facebook.com/tr.
// Query strings, fragments and hostnames appearing inside paths never match.
export function matchesTracker(url, rule) {
  const [ruleHost, ...pathParts] = rule.toLowerCase().split("/");
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host !== ruleHost && !host.endsWith("." + ruleHost)) return false;
  if (!pathParts.length) return true;
  const path = "/" + pathParts.join("/");
  const actual = url.pathname.toLowerCase();
  return actual === path || actual.startsWith(path + "/");
}
