import { isThirdParty } from "../domains.js";

/** Reduce browser cookies to metadata. The value is dropped here and never leaves. */
export function describeCookies(cookies, pageHost) {
  return cookies.map((c) => ({
    name: c.name,
    domain: c.domain.replace(/^\./, "").toLowerCase(),
    thirdParty: isThirdParty(c.domain, pageHost),
    persistent: c.expires > 0,
    secure: Boolean(c.secure),
    httpOnly: Boolean(c.httpOnly),
    // "None" is only valid with Secure, so without it the browser is reporting a default.
    sameSite: ["Strict", "Lax", "None"].includes(c.sameSite) && (c.sameSite !== "None" || c.secure) ? c.sameSite : null,
  }));
}
