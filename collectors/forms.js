import { classifyFields, collectVisibleFields } from "../fields.js";

/** Categories of visible form fields. Values typed into fields are never read. */
export async function collectForms(page) {
  const main = page.mainFrame();
  const forms = classifyFields(await main.evaluate(collectVisibleFields)).map((f) => ({ ...f, evidenceSource: "main_frame" }));
  for (const frame of page.frames()) {
    if (frame === main) continue;
    try {
      const element = await frame.frameElement();
      if (!element || !(await element.isVisible())) continue;
      for (const f of classifyFields(await frame.evaluate(collectVisibleFields))) forms.push({ ...f, evidenceSource: "embedded_frame" });
    } catch { /* The frame was removed while the page was being read. */ }
  }
  return [...new Map(forms.map((f) => [f.label + "|" + f.evidenceSource, f])).values()];
}
