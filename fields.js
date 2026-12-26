const normalize = (value) => String(value).replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

// Classify field metadata without reading user-entered values.
export function classifyFields(fields) {
  const found = new Map();
  for (const field of fields) {
    const type = (field.type || "text").toLowerCase();
    if (["hidden", "submit", "button", "reset", "image", "checkbox", "radio"].includes(type)) continue;
    const parts = [field.name, field.id, field.autocomplete, field.placeholder, field.label].filter(Boolean).map(normalize);
    // "email address" and "web address" do not ask for a postal address.
    const text = parts.join(" | ").replace(/\b(e ?mail|ip|mac|web|site|url) address(es)?\b/g, "$1");
    // A bare word such as "name" is only trusted when it is the whole attribute.
    const exactly = (...words) => parts.some((p) => words.includes(p));
    const word = (pattern) => new RegExp("\\b(?:" + pattern + ")\\b", "i").test(text);
    const add = (label, hint) => found.set(label, { label, hint });
    if (type === "email" || word("email|e mail")) add("Email address", "email field");
    if (type === "password") add("Password", "password field");
    if (type === "tel" || word("phone|telephone|tel|mobile (?:number|no|phone)") || exactly("mobile")) add("Phone number", "phone field");
    if (word("fname|lname|fullname|surname|(?:full|first|last|given|family|middle|your) name") || exactly("name")) add("Name", "name field");
    if (word("address|street|zip|zip ?code|postal|postcode|pin ?code")) add("Postal address", "address field");
    if (word("cc number|cc exp|cc csc|credit card|card number|cvv|cvc")) add("Payment / card details", "payment field");
    if (word("dob|birth|birthday|bday|birthdate")) add("Date of birth", "birthday field");
    if (word("company|organi[sz]ation|employer")) add("Company / employer", "company field");
    if (type === "search" || word("search|query")) add("Search queries", "search field");
    if (type === "file") add("Uploaded files", "file upload");
  }
  return [...found.values()];
}

// Runs in the page. Visibility is evaluated in the browser for deep scans.
export function collectVisibleFields() {
  return [...document.querySelectorAll("input, textarea, select")].filter((el) => {
    if (el.type === "hidden" || el.disabled || el.closest("[hidden], [inert]")) return false;
    if (!el.getClientRects().length) return false;
    for (let node = el; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse" || style.opacity === "0") return false;
    }
    return true;
  }).map((el) => ({
    type: el.getAttribute("type") || "text", name: el.name, id: el.id,
    autocomplete: el.getAttribute("autocomplete"), placeholder: el.placeholder,
    label: [...(el.labels || [])].map((l) => l.textContent).join(" "),
  }));
}
