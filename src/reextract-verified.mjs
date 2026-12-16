#!/usr/bin/env node
// Re-run the current extraction rules over already extracted notice text (no network, zero LLM tokens).
//
//   node src/reextract-verified.mjs [--ids-file=<path>] [--data-dir=./data]
//
// Regenerates <data>/verified/<safeId>.json with the latest extractGrantFields() rules from the full notice
// texts kept in <data>/extracted/*.md (written by verify-batch.mjs / archive-cache.mjs) and prints before / after
// statistics. Optional LLM output and extraction logs of existing records are preserved.

import { readdirSync, readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { extractGrantFields } from "./extract-fields.mjs";
import { readIdsFile } from "./extract-llm.mjs";
import { argValue, resolvePaths } from "./lib/config.mjs";
import { readRecord, safeId } from "./verified-store.mjs";

const PATHS = resolvePaths();
const EXTRACTED_DIR = PATHS.extracted;
const VERIFIED_DIR = PATHS.verified;

/** Extracted markdown -> { body, verifiedFrom, title, sourceLabel }. Header format: see writeExtractedMarkdown(). */
export function parseMd(raw, base) {
  const sep = raw.indexOf("\n---\n");
  const header = sep >= 0 ? raw.slice(0, sep) : "";
  const body = sep >= 0 ? raw.slice(sep + 5).trim() : raw;
  const fileMatch = header.match(/^<!--[^\n]*\|\s*file:\s*(.+?)\s*-->$/m);
  const extMatch = header.match(/^- file:\s*(.+?)\s+\((hwpx?|pdf|zip|docx|pptx|xlsx|png|jpe?g|html),/m);
  const verifiedFrom = (fileMatch?.[1] || extMatch?.[1] || base).trim().slice(0, 60);
  const ext = (extMatch?.[2] || verifiedFrom.match(/\.(hwpx?|pdf|zip|docx|pptx|xlsx|png|jpe?g)$/i)?.[1] || "hwp").toUpperCase();
  const title = header.match(/^# (.+)$/m)?.[1] ?? "";
  const ocr = /^- method: ocr-/m.test(header);
  const sourceLabel = `${ext === "HTML" ? "detail page" : `notice ${ext}`}${ocr ? " OCR" : ""}`;
  return { body, verifiedFrom: `${ocr ? "ocr:" : ""}${verifiedFrom}`.slice(0, 60), title, sourceLabel };
}

/** Optional LLM output and extraction logs are not erased by a regex re-extraction. */
function preserved(outPath) {
  const { llm, extractMethod, extractMeta } = readRecord(outPath) ?? {};
  return Object.fromEntries(Object.entries({ extractMethod, extractMeta, llm }).filter(([, v]) => v));
}

function resolveId(base, outPath) {
  if (existsSync(outPath)) {
    try {
      const prev = JSON.parse(readFileSync(outPath, "utf8"));
      if (prev.id) return prev.id;
    } catch { /* fall back */ }
  }
  return base.replace(/^(bizinfo(?:-event)?)_/, "$1:").replace(/^(kstartup|gov24|mss24|ccei|kocca|s2bridge|startuprecipe)_/, "$1:");
}

function snapshotStats() {
  const s = { total: 0, verifiedTrue: 0, verifiedFalse: 0, emptyEvidence: 0, regHard: 0, regCond: 0, regSoft: 0 };
  if (!existsSync(VERIFIED_DIR)) return s;
  for (const f of readdirSync(VERIFIED_DIR)) {
    if (!f.endsWith(".json")) continue;
    s.total++;
    try {
      const v = JSON.parse(readFileSync(`${VERIFIED_DIR}/${f}`, "utf8"));
      if (v.verified) s.verifiedTrue++;
      else s.verifiedFalse++;
      if (typeof v.evidence === "string" && v.evidence.trim().endsWith("-")) s.emptyEvidence++;
      if (v.regionRule === "hard") s.regHard++;
      else if (v.regionRule === "conditional") s.regCond++;
      else if (v.regionRule === "soft") s.regSoft++;
    } catch { /* ignore */ }
  }
  return s;
}

function main() {
  const argv = process.argv.slice(2);
  mkdirSync(VERIFIED_DIR, { recursive: true });
  const before = snapshotStats();
  const idsFile = argValue(argv, "ids-file");
  const wanted = idsFile ? new Set(readIdsFile(idsFile).map(safeId)) : null;
  if (!existsSync(EXTRACTED_DIR)) { console.error(`no extracted text in ${EXTRACTED_DIR}`); process.exit(1); }
  const files = readdirSync(EXTRACTED_DIR).filter((f) => f.endsWith(".md") && (!wanted || wanted.has(f.slice(0, -3)))).sort();
  // Integrated-notice detection also looks at the summary: take it from grants.json when available.
  const summaries = existsSync(PATHS.grants)
    ? new Map(JSON.parse(readFileSync(PATHS.grants, "utf8")).grants.map((g) => [safeId(g.id), g.summary]))
    : new Map();

  let updated = 0, skippedEmpty = 0;
  for (const f of files) {
    const base = f.replace(/\.md$/, "");
    const raw = readFileSync(`${EXTRACTED_DIR}/${f}`, "utf8");
    const { body, verifiedFrom, title, sourceLabel } = parseMd(raw, base);
    if (!body) { skippedEmpty++; continue; }
    const outPath = `${VERIFIED_DIR}/${base}.json`;
    const id = resolveId(base, outPath);
    const fields = extractGrantFields(body, sourceLabel, { title, summary: summaries.get(base) });
    const out = { id, verifiedFrom, ...fields, ...preserved(outPath) };
    writeFileSync(outPath, JSON.stringify(out, null, 2));
    updated++;
  }

  const after = snapshotStats();
  console.log(`re-extraction done: ${updated} (skipped ${skippedEmpty} empty texts)`);
  console.log("before:", JSON.stringify(before));
  console.log("after :", JSON.stringify(after));
}

main();
