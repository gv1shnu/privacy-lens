// Classify field metadata without reading user-entered values.
export function classifyFields(fields) {
  const found = new Map();
  for (const field of fields) {
    const type = (field.type || "text").toLowerCase();
    if (["hidden", "submit", "button", "reset", "image", "checkbox", "radio"].includes(type)) continue;
    const text = [field.name, field.id, field.autocomplete, field.placeholder, field.label]
      .filter(Boolean).join(" ").replace(/([a-z])([A-Z])/g, "$1 $2")
      .toLowerCase().replace(/[^a-z0-9]+/g, " ");
    const word = (pattern) => new RegExp("\\b(?:" + pattern + ")\\b", "i").test(text);
    const add = (label, hint) => found.set(label, { label, hint });
    if (type === "email" || word("email|e mail")) add("Email address", "email field");
    if (type === "password") add("Password", "password field");
    if (type === "tel" || word("phone|mobile|telephone|tel")) add("Phone number", "phone field");
    if (word("name|fname|lname|fullname")) add("Name", "name field");
    if (word("address|street|city|zip|postal")) add("Postal address", "address field");
    if (word("cc number|cc exp|cc csc|credit card|card number|cvv|cvc|payment")) add("Payment / card details", "payment field");
    if (word("dob|birth|birthday|bday|birthdate")) add("Date of birth", "birthday field");
    if (word("company|organization|employer")) add("Company / employer", "company field");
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
    autocomplete: el.autocomplete, placeholder: el.placeholder,
    label: [...(el.labels || [])].map((l) => l.textContent).join(" "),
  }));
}
