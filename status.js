// Decides what a visit's outcome means. Anything other than "complete" has no score.
export const SCAN_STATUSES = ["complete", "partial", "blocked", "failed", "unsupported"];

const CHALLENGE_TITLE = /^(access denied|just a moment|attention required|verify (that )?you are human|are you a robot|security check|request blocked|pardon our interruption)([ .!?|–—-]|$)/i;
const CHALLENGE_FRAME = /^https:\/\/(challenges\.cloudflare\.com|[a-z0-9-]+\.hcaptcha\.com|geo\.captcha-delivery\.com)\//;

export function responseState(status, title = "", timedOut = false, headers = {}) {
  if ([401, 403, 407, 429, 451].includes(status) || headers["cf-mitigated"] === "challenge" ||
      CHALLENGE_TITLE.test(title.trim())) return "blocked";
  if (!status || status < 200 || status >= 400) return "failed";
  return timedOut ? "partial" : "complete";
}

export function blockedCode(status, headers = {}) {
  if (headers["cf-mitigated"] === "challenge") return "challenge_page";
  if (status === 429) return "rate_limited";
  if (status === 401 || status === 407) return "authentication_required";
  if (status === 451) return "legally_unavailable";
  return status === 403 ? "access_denied" : "challenge_page";
}

/**
 * A nearly empty page that mostly shows a challenge widget is probably an
 * interstitial, but that is a guess. Report it as uncertain, never as clean.
 */
export function looksLikeChallenge(textLength, frameUrls) {
  return textLength < 300 && frameUrls.some((u) => CHALLENGE_FRAME.test(u));
}

export const ERROR_REASONS = {
  access_denied: "The site refused the visit (HTTP 403).",
  authentication_required: "The page requires a login.",
  browser_error: "The browser failed during the visit.",
  browser_unavailable: "This browser is not installed.",
  byte_limit: "The page exceeded the transfer limit.",
  challenge_page: "The site showed a bot challenge instead of its page.",
  challenge_suspected: "The page looked like a bot challenge, which could not be confirmed.",
  collection_incomplete: "Part of the evidence could not be collected.",
  connection_error: "The connection to the site failed.",
  connection_limit: "The page opened too many connections.",
  dns_error: "The domain did not resolve.",
  http_error: "The site returned an HTTP error.",
  legally_unavailable: "The site is unavailable for legal reasons (HTTP 451).",
  navigation_error: "The page could not be loaded.",
  navigation_timeout: "The page did not finish loading in time.",
  not_html: "The address did not return a web page.",
  prohibited_address: "The site led to a non-public network address.",
  prohibited_port: "The site led to a port the scanner does not allow.",
  rate_limited: "The site limited the request rate (HTTP 429).",
  tls_error: "The site's security certificate was rejected.",
  unsupported_url: "The site led to an unsupported address.",
};
