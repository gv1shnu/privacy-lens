// Decides what a visit's outcome means. Anything other than "complete" has no score.
export const SCAN_STATUSES = ["complete", "partial", "blocked", "failed", "unsupported"];

// Titles used by the common bot checks. Some of them answer with HTTP 200.
const CHALLENGE_TITLE = /^(access denied|access to this page has been denied|attention required|are you a (human|robot)|bot verification|checking your browser|client challenge|human verification|just a moment|pardon our interruption|request blocked|robot or human|security check|vercel security checkpoint|verify (that )?you are human)([ .!?|–—-]|$)/i;
const CHALLENGE_TEXT = /captcha|enable javascript|not a robot|unusual traffic|verify(ing)? (that )?you are (a )?human/i;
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
 * A nearly empty page that shows a challenge widget or talks about one is probably
 * an interstitial, but that is a guess. Report it as uncertain, never as clean.
 */
export function looksLikeChallenge(text, frameUrls) {
  return text.length < 300 && (CHALLENGE_TEXT.test(text) || frameUrls.some((u) => CHALLENGE_FRAME.test(u)));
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
  nearly_empty_page: "The page showed almost no text. The site may have sent the scanner a stand-in instead of its real page.",
  not_html: "The address did not return a web page.",
  page_too_complex: "The page's HTML took too long to read.",
  prohibited_address: "The site led to a non-public network address.",
  prohibited_port: "The site led to a port the scanner does not allow.",
  rate_limited: "The site limited the request rate (HTTP 429).",
  tls_error: "The site's security certificate was rejected.",
  unsupported_url: "The site led to an unsupported address.",
};
