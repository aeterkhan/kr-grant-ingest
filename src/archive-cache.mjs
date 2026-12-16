#!/usr/bin/env node
// Attachment cache archive and cleanup (disk space management).
//
// Purpose: the original notices in <data>/cache (HWP/HWPX/PDF, resumable download cache) are heavy
//   (hundreds of MB). This tool extracts the full text into <data>/extracted/ (about 1/25 of the size),
//   records the source link (sourceUrl) and integrity hash (sha256) in manifest.json, and can then safely
//   delete originals whose purpose is fulfilled (text extraction succeeded AND a re-download URL exists).
//
// Usage:
//   node src/archive-cache.mjs                          # extract + create/update the manifest (non-destructive). --force re-extracts.
//   node src/archive-cache.mjs --prune                  # (conservative) delete originals with ok extraction + URL. Scans / orphans are kept.
//   node src/archive-cache.mjs --prune --aggressive     # delete everything that has a URL (scans included); only orphans are kept.
//   node src/archive-cache.mjs --prune --dry-run        # only count what would be deleted.
//   (all commands accept --data-dir=<dir>, default ./data or KRGI_DATA_DIR)
//
// Lossless principle: scanned / image PDFs (no text), failed extractions and orphans (no URL) are never deleted,
// because they are the only copy of the content or cannot be re-acquired. Deterministic, zero LLM tokens.

import { readdirSync, statSync, mkdirSync, writeFileSync, readFileSync, existsSync, unlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { extractHwp, tableToMarkdown } from "./extract-hwp.mjs";
import { resolvePaths } from "./lib/config.mjs";

const PATHS = resolvePaths();
const CACHE = PATHS.cache;
const OUT = PATHS.extracted;
const MANIFEST = `${OUT}/manifest.json`;
const GRANTS = PATHS.grants;
const safeId = (id) => id.replace(/[^\w.-]/g, "_");
const MB = (x) => (x / 1048576).toFixed(0);

const argv = process.argv.slice(2);
const prune = argv.includes("--prune");
const aggressive = argv.includes("--aggressive");
const dryRun = argv.includes("--dry-run");
const force = argv.includes("--force");

function loadLinks() {
  const meta = new Map();
  if (!existsSync(GRANTS)) return meta;
  const { grants } = JSON.parse(readFileSync(GRANTS, "utf8"));
  for (const g of grants) {
    let url = "", name = "";
    for (const a of g.attachments ?? []) {
      const urls = String(a.url ?? "").split("@"), names = String(a.name ?? "").split("@");
      for (let i = 0; i < Math.max(urls.length, names.length); i++) {
        const u = (urls[i] ?? urls[0] ?? "").trim();
        if (u.length > 5 && /\.(hwpx?|pdf)$/i.test(names[i] ?? names[0] ?? "")) { url = u; name = (names[i] ?? names[0] ?? "").trim(); break; }
      }
      if (url) break;
    }
    meta.set(safeId(g.id), { url, name, title: g.title ?? "", org: g.org ?? "", source: g.source ?? "" });
  }
  return meta;
}

async function textFrom(path, ext) {
  if (ext === "pdf") return execFileSync("pdftotext", ["-layout", path, "-"], { maxBuffer: 80e6, stdio: ["ignore", "pipe", "ignore"] }).toString();
  const { body, tables } = await extractHwp(path);
  return body + "\n\n" + tables.map(tableToMarkdown).join("\n\n");
}

async function build() {
  if (!existsSync(CACHE)) { console.error(`no cache directory: ${CACHE}`); process.exit(1); }
  mkdirSync(OUT, { recursive: true });
  const links = loadLinks();
  const files = readdirSync(CACHE).filter((f) => /\.(pdf|hwpx?)$/i.test(f) && statSync(`${CACHE}/${f}`).isFile());
  const items = []; let ok = 0, empty = 0, fail = 0, textBytes = 0, n = 0;
  for (const f of files) {
    n++;
    const path = `${CACHE}/${f}`, ext = f.split(".").pop().toLowerCase(), base = f.replace(/\.(pdf|hwpx?)$/i, "");
    const bin = statSync(path).size, m = links.get(base) ?? { url: "", name: "", title: "", org: "", source: "" };
    const sha = createHash("sha256").update(readFileSync(path)).digest("hex");
    let status, textChars = 0, textPath = null;
    const mdPath = `${OUT}/${base}.md`;
    try {
      if (!force && existsSync(mdPath)) { status = "ok"; ok++; textChars = statSync(mdPath).size; textPath = `extracted/${base}.md`; }
      else {
        const t = (await textFrom(path, ext)).replace(/\n{3,}/g, "\n\n").trim();
        if (!t) { status = "empty"; empty++; }
        else {
          status = "ok"; ok++; textChars = t.length; textBytes += Buffer.byteLength(t); textPath = `extracted/${base}.md`;
          const header = `<!-- id: ${base} | source: ${m.source} | file: ${m.name} -->\n# ${m.title || base}\n\n` +
            `- org: ${m.org}\n- origin: ${m.url || "(no URL / orphan)"}\n- file: ${m.name} (${ext}, ${bin} bytes)\n- sha256: ${sha}\n\n---\n\n`;
          writeFileSync(mdPath, header + t);
        }
      }
    } catch (e) { status = "fail:" + String(e?.message ?? e).slice(0, 24); fail++; }
    items.push({ id: base, source: m.source, title: m.title, org: m.org, originalName: m.name, ext, bytes: bin, sha256: sha, sourceUrl: m.url || null, hasUrl: !!m.url, textChars, textPath, status });
    if (n % 250 === 0) console.error(`  ...${n}/${files.length}`);
  }
  writeFileSync(MANIFEST, JSON.stringify({ generatedAt: new Date().toISOString(), cacheDir: CACHE, note: "Full-text extraction of original attachments plus a link / integrity index. Files can be re-downloaded from sourceUrl.", count: items.length, items }, null, 2));
  console.log(`extracted ${items.length} | ok ${ok} | empty (scans) ${empty} | fail ${fail} -> ${OUT}/  (text ~${MB(textBytes)}MB)`);
  return items;
}

function doPrune() {
  if (!existsSync(MANIFEST)) { console.error("no manifest: run 'node src/archive-cache.mjs' first"); process.exit(1); }
  const { items } = JSON.parse(readFileSync(MANIFEST, "utf8"));
  let delN = 0, delB = 0, keepN = 0, keepB = 0;
  for (const it of items) {
    // Delete only with a re-download URL AND (conservative: text extraction succeeded / aggressive: regardless)
    const safe = it.hasUrl && (aggressive || it.status === "ok");
    const path = `${CACHE}/${it.id}.${it.ext}`;
    if (safe && existsSync(path)) {
      delN++; delB += it.bytes;
      if (!dryRun) unlinkSync(path);
    } else if (existsSync(path)) { keepN++; keepB += it.bytes; }
  }
  console.log(`${dryRun ? "[dry-run] " : ""}deleted ${delN} files, ${MB(delB)}MB reclaimed | kept ${keepN} files ${MB(keepB)}MB (scans / orphans / failures)`);
  console.log(`policy: ${aggressive ? "aggressive (everything with a URL)" : "conservative (extraction ok + URL only)"} | deleted files can be re-downloaded from manifest.sourceUrl`);
}

if (prune) doPrune();
else await build();
