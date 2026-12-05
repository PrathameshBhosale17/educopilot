// Renders tests/ai_quality/fixtures/sources.json to the evaluation PDFs in fixtures/pdf/.
//   text documents  -> Chromium page.pdf()  (real text layer, system fonts: Nirmala UI covers Devanagari/Bengali/Tamil)
//   scanned=true    -> each page rasterised to PNG (fixtures/pdf/_raster/) and wrapped into an image-only PDF by
//                      raster_to_pdf.py (no text layer at all, like a phone scan).
// Usage (from the repository root):
//   node tests/ai_quality/fixtures/build_fixtures.mjs
//   .venv\Scripts\python.exe tests/ai_quality/fixtures/raster_to_pdf.py
// Playwright is resolved from team4c/node_modules (already installed; nothing new is installed).
import { createRequire } from "node:module";
import { readFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, "..", "..", "..", "team4c", "package.json"));
const { chromium } = require("playwright");

const sources = JSON.parse(readFileSync(join(here, "sources.json"), "utf8"));
const out = join(here, "pdf");
const raster = join(out, "_raster");
mkdirSync(raster, { recursive: true });

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const pageHtml = (lines) =>
  `<section class="page"><h1>${esc(lines[0])}</h1>${lines.slice(1).map((l) => `<p>${esc(l)}</p>`).join("")}</section>`;
const html = (doc) => `<!doctype html><html lang="${doc.lang}"><head><meta charset="utf-8"><style>
  @page { size: A4; margin: 0; }
  body { margin: 0; font-family: "Nirmala UI", "Segoe UI", Arial, sans-serif; color: #111; background: #fff; }
  .page { box-sizing: border-box; width: 794px; height: 1123px; padding: 72px; page-break-after: always; overflow: hidden; }
  .page:last-child { page-break-after: auto; }
  h1 { font-size: 24px; margin: 0 0 24px; } p { font-size: 17px; line-height: 1.6; margin: 0 0 14px; }
</style></head><body>${doc.pages.map(pageHtml).join("")}</body></html>`;

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 794, height: 1123 }, deviceScaleFactor: 2 });
  for (const doc of sources.documents) {
    await page.setContent(html(doc), { waitUntil: "load" });
    await page.evaluate(() => document.fonts.ready);
    if (!doc.scanned) {
      await page.pdf({ path: join(out, doc.file), format: "A4", printBackground: true });
      console.log("pdf ", doc.file);
      continue;
    }
    const sections = await page.$$("section.page");
    for (let i = 0; i < sections.length; i++) {
      const png = join(raster, `${doc.id}-p${i + 1}.png`);
      await sections[i].screenshot({ path: png });
      console.log("png ", png);
    }
  }
} finally {
  await browser.close();
}
