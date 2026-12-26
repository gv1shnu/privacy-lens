// Everything that could identify a visit or a visitor is removed before storage.

/** The page address without credentials, query, fragment or path details. */
export function redactUrl(href) {
  const url = new URL(href);
  return `${url.protocol}//${url.hostname}/`;
}

/**
 * Some providers put a per-visitor code in the hostname. Long labels that mix
 * digits and letters are replaced. The registrable domain always stays readable.
 */
export function redactHost(host) {
  if (!host) return null;
  const labels = host.toLowerCase().split(".");
  return labels.map((label, i) =>
    i < labels.length - 2 && label.length >= 16 && /\d/.test(label) && /[a-z]/.test(label) && !label.includes("--") ? "redacted" : label).join(".");
}

// Shapes of values that must never appear in the dataset.
export const FORBIDDEN = [
  ["json_web_token", /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ["authorization_header", /\b(bearer|basic)\s+[A-Za-z0-9+/=_-]{16,}/i],
  ["aws_key", /\bA(KIA|SIA)[0-9A-Z]{16}\b/],
  ["kaggle_token", /\bKGAT_[A-Za-z0-9]{16,}/],
  ["github_token", /\bgh[pousr]_[A-Za-z0-9]{30,}/],
  ["private_key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["email_address", /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/],
  ["query_string", /https?:\/\/[^\s"]*[?#]/],
  ["database_url", /postgres(ql)?:\/\//i],
];
