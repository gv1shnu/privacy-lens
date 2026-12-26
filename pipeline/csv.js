// Small RFC 4180 reader and writer. An empty unquoted cell is null.
const cell = (v) => {
  if (v === null || v === undefined) return "";
  const text = v instanceof Date ? v.toISOString() : String(v);
  return text === "" || /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

export const toCsv = (columns, rows) =>
  [columns.join(","), ...rows.map((r) => columns.map((c) => cell(r[c])).join(","))].join("\n") + "\n";

export function parseCsv(text) {
  const rows = [];
  let row = [], value = "", quoted = false, wasQuoted = false;
  const endCell = () => { row.push(value === "" && !wasQuoted ? null : value); value = ""; wasQuoted = false; };
  const endRow = () => { endCell(); rows.push(row); row = []; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') value += c;
      else if (text[i + 1] === '"') { value += '"'; i++; }
      else quoted = false;
    } else if (c === '"') { quoted = true; wasQuoted = true; }
    else if (c === ",") endCell();
    else if (c === "\n") endRow();
    else if (c !== "\r") value += c;
  }
  if (quoted) throw new Error("Unclosed quote in CSV");
  if (value || row.length) endRow();
  const [columns = [], ...body] = rows;
  return { columns, rows: body };
}
