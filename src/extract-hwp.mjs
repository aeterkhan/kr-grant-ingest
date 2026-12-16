#!/usr/bin/env node
// HWP / HWPX attachment text and table extractor (rhwp Rust + WASM engine).
//
//   notice / guide (.hwp / .hwpx) -> plain body text + tables (markdown, merged cells preserved) + metadata
//   = the input for deterministic parsing of eligibility, amounts, schedule.
//
// Usage:  node src/extract-hwp.mjs <file.hwp> [--save] [--preview] [--out-dir=<dir>]
//
// Engine: @rhwp/core (reads HWP 5.0 binaries and HWPX). No Hancom Office / Windows needed.
// The traversal logic mirrors the verified walker of hwp-mcp (dist/core/document.js).

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { extname, basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import init, { HwpDocument } from "@rhwp/core";

const require = createRequire(import.meta.url);

// -- WASM initialisation (the rhwp layout measurement shim is required) --
function installMeasureShim() {
  if (typeof globalThis.measureTextWidth === "function") return;
  globalThis.measureTextWidth = (font, text) => {
    const m = /([0-9.]+)\s*(px|pt)?/.exec(font);
    const size = m ? parseFloat(m[1]) : 12;
    let w = 0;
    for (const ch of text) {
      const cp = ch.codePointAt(0) ?? 0;
      const cjk =
        (cp >= 0x3000 && cp <= 0x303f) || (cp >= 0x3040 && cp <= 0x30ff) ||
        (cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0x4e00 && cp <= 0x9fff) ||
        (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xff00 && cp <= 0xffef);
      w += cjk ? size : size * 0.55;
    }
    return w;
  };
}
let ready = null;
function initRhwp() {
  if (ready) return ready;
  ready = (async () => {
    installMeasureShim();
    await init({ module_or_path: readFileSync(require.resolve("@rhwp/core/rhwp_bg.wasm")) });
  })();
  return ready;
}

function getFormat(path) {
  const ext = extname(path).toLowerCase();
  if (ext === ".hwp" || ext === ".hwpx") return ext.slice(1);
  throw new Error(`unsupported format: ${ext} (only .hwp / .hwpx)`);
}

// -- traversal (mirrors hwp-mcp document.js) --
function controlCount(doc, s, p) {
  const raw = doc.getControlTextPositions(s, p);
  if (!raw) return 0;
  try { const a = JSON.parse(raw); return Array.isArray(a) ? a.length : 0; } catch { return 0; }
}

function walkBody(doc) {
  const lines = [];
  const sc = doc.getSectionCount();
  for (let s = 0; s < sc; s++) {
    const pc = doc.getParagraphCount(s);
    for (let p = 0; p < pc; p++) {
      const len = doc.getParagraphLength(s, p);
      lines.push(len === 0 ? "" : doc.getTextRange(s, p, 0, len));
    }
  }
  return lines.join("\n");
}

function readCellText(doc, s, p, ci, cellIdx) {
  let pc;
  try { pc = doc.getCellParagraphCount(s, p, ci, cellIdx); } catch { return ""; }
  const lines = [];
  for (let cp = 0; cp < pc; cp++) {
    let len;
    try { len = doc.getCellParagraphLength(s, p, ci, cellIdx, cp); } catch { continue; }
    if (len === 0) { lines.push(""); continue; }
    try { lines.push(doc.getTextInCell(s, p, ci, cellIdx, cp, 0, len)); } catch { lines.push(""); }
  }
  return lines.join("\n").trim();
}

function walkTables(doc) {
  const out = [];
  const sc = doc.getSectionCount();
  for (let s = 0; s < sc; s++) {
    const pc = doc.getParagraphCount(s);
    for (let p = 0; p < pc; p++) {
      const n = controlCount(doc, s, p);
      for (let ci = 0; ci < n; ci++) {
        let dimsJson;
        try { dimsJson = doc.getTableDimensions(s, p, ci); } catch { continue; }
        if (!dimsJson || dimsJson === "null") continue;
        let dims;
        try { dims = JSON.parse(dimsJson); } catch { continue; }
        const rows = Number(dims.rowCount ?? dims.rows ?? dims.row_count ?? 0);
        const cols = Number(dims.colCount ?? dims.cols ?? dims.col_count ?? 0);
        const cellCount = Number(dims.cellCount ?? dims.cell_count ?? rows * cols);
        if (rows === 0 || cols === 0) continue;
        // Merged cells: cellCount < rows*cols -> place with getCellInfo(row, col)
        const cells = Array.from({ length: rows }, () => Array(cols).fill(""));
        for (let cellIdx = 0; cellIdx < cellCount; cellIdx++) {
          let row = 0, col = 0;
          try {
            const info = JSON.parse(doc.getCellInfo(s, p, ci, cellIdx));
            row = Number(info.row ?? info.r ?? 0);
            col = Number(info.col ?? info.c ?? 0);
          } catch {
            row = Math.floor(cellIdx / cols); col = cellIdx % cols;
          }
          if (row >= rows || col >= cols) continue;
          cells[row][col] = readCellText(doc, s, p, ci, cellIdx);
        }
        out.push({ section: s, paragraph: p, rows, cols, cells });
      }
    }
  }
  return out;
}

const escapeMd = (s) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");
function tableToMarkdown(t) {
  if (t.rows === 0 || t.cols === 0) return "";
  const [header, ...rest] = t.cells;
  const lines = [
    "| " + header.map(escapeMd).join(" | ") + " |",
    "| " + Array(t.cols).fill("---").join(" | ") + " |",
  ];
  for (const row of rest) lines.push("| " + row.map(escapeMd).join(" | ") + " |");
  return lines.join("\n");
}

// -- Reusable entry point: file -> { body, tables, meta }. Imported by the batch and field extractors. --
export async function extractHwp(file) {
  if (!existsSync(file)) throw new Error(`file not found: ${file}`);
  getFormat(file);
  await initRhwp();
  const doc = new HwpDocument(new Uint8Array(readFileSync(file)));
  const sectionCount = doc.getSectionCount();
  let pageCount = 0;
  try { pageCount = doc.pageCount(); } catch { /* optional */ }
  const body = walkBody(doc);
  const tables = walkTables(doc);
  doc.free();
  return { sectionCount, pageCount, body, tables };
}

export { tableToMarkdown };

async function main() {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith("--"));
  const save = args.includes("--save");
  const preview = args.includes("--preview"); // printing the body is opt-in (default: statistics only)
  const outDir = args.find((a) => a.startsWith("--out-dir="))?.slice(10) || "data/out";
  if (!file) {
    console.error("usage: node src/extract-hwp.mjs <file.hwp> [--save] [--preview] [--out-dir=<dir>]");
    process.exit(1);
  }
  const { sectionCount, pageCount, body, tables } = await extractHwp(file);

  const tableMd = tables.map((t, i) => `### Table ${i + 1} (${t.rows}x${t.cols})\n${tableToMarkdown(t)}`).join("\n\n");
  const full = `# ${basename(file)}\n\n- sections ${sectionCount} | pages ${pageCount} | tables ${tables.length} | body ${body.length} chars\n\n## Body\n\n${body}\n\n## Tables\n\n${tableMd}\n`;

  // Statistics only by default; body / table preview only with --preview.
  console.log(`✓ ${basename(file)}`);
  console.log(`  sections ${sectionCount} | pages ${pageCount} | tables ${tables.length} | body ${body.length} chars`);
  if (preview) {
    console.log(`\n--- first 1200 chars of the body ---\n${body.slice(0, 1200)}`);
    console.log(`\n--- ${tables.length} tables (sizes) ---`);
    tables.forEach((t, i) => console.log(`  table ${i + 1}: ${t.rows}x${t.cols}`));
  }

  if (save) {
    mkdirSync(outDir, { recursive: true });
    const outPath = join(outDir, basename(file).replace(/\.(hwp|hwpx)$/i, "") + ".extract.md");
    writeFileSync(outPath, full);
    console.log(`\nfull extraction saved -> ${outPath}`);
  }
}

// main() only when run directly - not when imported (field extractor / batch)
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error("extract failed:", e.message); process.exit(1); });
}
