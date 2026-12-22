#!/usr/bin/env node
// Batch attachment parsing (deterministic, zero LLM tokens): turn "check the notice" into structured data.
//
//   For each announcement the notice file is read - HWP/HWPX via rhwp, PDF/ZIP/DOCX/PPTX/XLSX/PNG/JPG via
//   python/ocr_and_extract.py, and for announcements without attachments the detail page via
//   python/fetch_detail_pages.py - then extractGrantFields() -> <data>/verified/<id>.json
//   (OCR results carry extractMethod:"ocr", attempts are logged in extractMeta).
//   The same text goes through python/parse_sections.py for the contact block and the notice lineage key (seriesKey).
//
// Usage:
//   node src/verify-batch.mjs --all                # every announcement with a readable attachment (or a crawlable detail page)
//   node src/verify-batch.mjs bizinfo:PBLN_...     # specific ids (--id=a,b works too)
//   node src/verify-batch.mjs --ids-file=<path>    # JSON array, {ids}, or one id per line
//   Options: --grants=<path>      announcement metadata (default <data-dir>/grants.json)
//            --data-dir=<dir>     base directory (default ./data or KRGI_DATA_DIR)
//            --limit=N            at most N announcements
//            --force              ignore the cache, re-download, retry permanent failures
//            --skip-verified      skip announcements that were already parsed
//            --text-only          only fill <data>/extracted, leave verified records untouched
//            --log=<path>         per-announcement result JSON
//
// Downloads are restricted to the hosts in config/allowed-hosts.json (SSRF guard, redirect / size caps) and
// honour robots.txt. Cache directory <data>/cache makes reruns resumable. Zero LLM tokens.

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { extractHwp, tableToMarkdown } from "./extract-hwp.mjs";
import { extractGrantFields } from "./extract-fields.mjs";
import { readIdsFile } from "./extract-llm.mjs";
import { argValue, optInEnabled, resolvePaths, sleep, UA } from "./lib/config.mjs";
import { RobotsChecker } from "./lib/robots.mjs";
import { SsrfError, assertSafeUrl, guardedFetch, loadAllowedHosts } from "./lib/ssrf.mjs";
import { pendingIds, readRecord, safeId, saveFailure, saveVerifiedRecord, writeExtractedMarkdown } from "./verified-store.mjs";

const PATHS = resolvePaths();
const CACHE = PATHS.cache;
const VERIFIED = PATHS.verified;
const EXTRACTED = PATHS.extracted; // full-text extraction of each notice (the optional extract-llm step reads the body from here)
const MAX_DOWNLOAD_BYTES = 80 * 1024 * 1024;
const OPT_INS = ["s2bridge", "startuprecipe"].filter((slug) => optInEnabled(slug));
const ALLOWED_HOSTS = loadAllowedHosts(undefined, { optIn: OPT_INS });

// robots.txt of attachment hosts is fetched through the same guard (allowlist, public addresses, capped redirects and size).
const robots = new RobotsChecker({
  fetchImpl: async (url) => {
    const got = await guardedFetch(String(url), { allowedHosts: ALLOWED_HOSTS, maxRedirects: 2, maxBytes: 512 * 1024, timeoutMs: 10_000 });
    return new Response(got.buffer, { status: got.status });
  },
});

const ATTACHMENT_EXT = /\.(hwpx?|pdf|zip|docx|pptx|xlsx|png|jpe?g)$/i;
const EXT = (n) => (String(n).match(ATTACHMENT_EXT)?.[1] ?? "").toLowerCase();
// A file such as "모집공고 및 신청서 양식.hwpx" (notice and form in one file) is not counted as a form.
const isForm = (n) => /서식|신청서|양식|결과보고|동의서|확약서|체크리스트|제출\s*서류|기술서|사업\s*계획서|작성\s*가이드|참고용/.test(n) && !/공고문|공고[\s_]*(?:및|과|와|[,·+&/])/.test(n);
const isNotice = (n) => /공고문|공고|모집|안내|사업\s*계획|선정\s*계획/.test(n);
const TYPE_RANK = { hwp: 0, hwpx: 0, pdf: 0, zip: 1, docx: 2, pptx: 2, xlsx: 2, png: 3, jpg: 3, jpeg: 3 };
const MAX_CANDIDATES = 3;
const MIN_TEXT_CHARS = 100; // non-space characters; with fewer the body is not considered obtained
const MIN_OCR_CHARS = 50;   // a single event poster has little text; this still separates it from a logo-only banner
const MAX_IMAGE_OCR = 5;
const SHORT_BODY_CHARS = 800;

/** attachments (name / URL may be joined with "@") -> list of files with a supported extension */
export function listAttachments(g) {
  const files = [];
  for (const a of g.attachments ?? []) {
    const names = String(a.name ?? "").split("@");
    const urls = String(a.url ?? "").split("@");
    for (let i = 0; i < Math.max(names.length, urls.length); i++) {
      const name = (names[i] ?? names[0] ?? "").trim();
      const url = (urls[i] ?? urls[0] ?? "").trim();
      if (url && EXT(name)) files.push({ name, url, ext: EXT(name) });
    }
  }
  return files;
}

const groupOf = (name) => (isForm(name) ? 2 : isNotice(name) ? 0 : 1); // 1) explicit notice 2) not a form 3) anything

/** Most likely notice first. Within a tier: hwp/hwpx/pdf > zip > docx/pptx/xlsx > images, then original order. */
export const rankAttachments = (files) =>
  [...files].sort((a, b) => groupOf(a.name) - groupOf(b.name) || TYPE_RANK[a.ext] - TYPE_RANK[b.ext]);

/** Pick one notice file. */
export const pickNotice = (g) => rankAttachments(listAttachments(g))[0] ?? null;

/** Candidates to try when the first one fails. Forms are never used as a substitute. */
export const candidatesOf = (files) => rankAttachments(files).filter((f, i) => i === 0 || !isForm(f.name)).slice(0, MAX_CANDIDATES);

const charCount = (text) => String(text ?? "").replace(/\s/g, "").length;
const script = (name) => fileURLToPath(new URL(`../python/${name}`, import.meta.url));

// Opt-in flags given on the command line are forwarded to the Python helpers through the environment.
const PY_ENV = { ...process.env, ...Object.fromEntries(OPT_INS.map((slug) => [`KRGI_ENABLE_${slug.toUpperCase()}`, "1"])) };

function python(args) {
  try {
    return JSON.parse(execFileSync("python3", args, { maxBuffer: 60e6, timeout: 900_000, env: PY_ENV }).toString());
  } catch (e) {
    return { ok: false, errorCode: e?.code === "ENOENT" ? "ocr-unavailable" : "error", error: String(e?.message ?? e).slice(0, 120) };
  }
}

async function hwpText(file) {
  const { body, tables } = await extractHwp(file);
  return body + "\n" + tables.map(tableToMarkdown).join("\n");
}

/** File -> { ok, text, method } | { ok:false, code, reason }. hwp/hwpx via rhwp, everything else via ocr_and_extract.py. */
export async function extractText(file, ext) {
  const hwp = async (path, method) => {
    try {
      const text = await hwpText(path);
      return charCount(text) >= MIN_TEXT_CHARS ? { ok: true, text, method } : { ok: false, code: "empty-hwp", reason: "no HWP body text" };
    } catch (e) {
      const reason = String(e?.message ?? e).slice(0, 80);
      return { ok: false, code: /암호|encrypt|password/i.test(reason) ? "encrypted" : "extract", reason };
    }
  };
  if (ext === "hwp" || ext === "hwpx") return hwp(file, "hwp");
  const out = python([script("ocr_and_extract.py"), file, "--json"]);
  if (!out.ok) return { ok: false, code: out.errorCode ?? "error", reason: out.error };
  if (out.hwpPath) {
    try { return await hwp(out.hwpPath, "zip-hwp"); }
    finally { rmSync(out.tempDir, { recursive: true, force: true }); }
  }
  const floor = String(out.method).startsWith("ocr-") ? MIN_OCR_CHARS : MIN_TEXT_CHARS;
  if (charCount(out.text) < floor) return { ok: false, code: "empty", reason: `${out.method} ${out.chars} chars` };
  return { ok: true, text: out.text, method: out.method };
}

const looksLikeHtml = (buffer) => /^\s*<(?:!doctype html|html)\b/i.test(buffer.subarray(0, 200).toString("utf8"));

/** Download an attachment (skipped when cached). Success -> null, failure -> { ok:false, code, reason }.
 *  Guarded: allowlisted hosts only, DNS must resolve to public addresses, redirects and size capped, robots.txt honoured. */
async function download(url, cacheFile, force) {
  if (!force && existsSync(cacheFile)) return null;
  try {
    await assertSafeUrl(url, { allowedHosts: ALLOWED_HOSTS }); // allowlist + public addresses first: nothing is requested from other hosts, not even robots.txt
  } catch (e) {
    return { ok: false, code: e.code === "dns" ? "net-fail" : "blocked", reason: String(e.message).slice(0, 120) };
  }
  if (!(await robots.allowed(url))) return { ok: false, code: "blocked-robots", reason: "disallowed by robots.txt" };
  let status = 0, buffer = null;
  for (let attempt = 0; attempt < 3; attempt++) { // retry transient throttling / network errors (with back-off)
    try {
      const got = await guardedFetch(url, { allowedHosts: ALLOWED_HOSTS, maxBytes: MAX_DOWNLOAD_BYTES, headers: UA });
      status = got.status;
      if (status >= 200 && status < 300) { buffer = got.buffer; break; }
      if (status === 404 || status === 410) break;
    } catch (e) {
      if (e instanceof SsrfError) {
        await sleep(500);
        return { ok: false, code: e.code === "dns" ? "net-fail" : "blocked", reason: e.message.slice(0, 120) };
      }
      status = 0;
    }
    await sleep(800 * (attempt + 1));
  }
  await sleep(Math.max(500, Math.min((await robots.delayFor(url).catch(() => 0)) ?? 0, 10) * 1000)); // rate limit (politeness) + site Crawl-delay
  if (!buffer) return { ok: false, code: status ? `http-${status}` : "net-fail", reason: "" };
  if (!buffer.length || looksLikeHtml(buffer)) return { ok: false, code: "html-response", reason: "HTML or empty response instead of a file" };
  await mkdir(CACHE, { recursive: true });
  await writeFile(cacheFile, buffer);
  return null;
}

/** Files found on a detail page are downloaded only through fetch_detail_pages.py (host allowlist, public address check, robots.txt). */
async function guardedDownload(source, url, cacheFile, force) {
  if (!force && existsSync(cacheFile)) return null;
  await mkdir(CACHE, { recursive: true });
  const out = python([script("fetch_detail_pages.py"), `--source=${source}`, `--download=${url}`, `--out=${cacheFile}`]);
  return out.ok ? null : { ok: false, code: out.errorCode ?? "error", reason: out.error };
}

/** Read the candidates in order and return the first success. When all fail, a failure worth retrying is preferred. */
async function firstReadable(g, files, fetchFile, force) {
  const failures = [];
  for (const [index, att] of files.entries()) {
    const cacheFile = `${CACHE}/${safeId(g.id)}${index ? `.alt${index}` : ""}.${att.ext}`;
    const failed = await fetchFile(att.url, cacheFile, force);
    const out = failed ?? await extractText(cacheFile, att.ext);
    if (out.ok) return { ...out, att, cacheFile };
    failures.push({ ...out, reason: `${att.ext} ${out.reason ?? ""}`.trim() });
  }
  const transient = failures.find((f) => /^(?:net-fail|ocr-unavailable|timeout|error|no-bs4)$|^http-(?!404|410)/.test(f.code));
  return transient ?? failures[0] ?? null;
}

// Sources whose detail page carries the full notice even without attachments. The bizinfo detail "project overview"
// repeats the API summary, so it is not used. startuprecipe is opt-in.
const DETAIL_SOURCES = { startuprecipe: { host: /(?:^|\.)startuprecipe\.co\.kr$/, start: '<div class="content-inner', ends: ['class="robots-nocontent sd-block', "jnews_content_bottom_ads", "jnews_related_post_container"] } };
const DETAIL_MIN_CHARS = 600;

/** Detail page HTML -> plain notice body. null when the body block is not found or not clearly longer than the summary (a summary is not a body). */
export function detailBodyOf(source, html, summary = "") {
  const rule = DETAIL_SOURCES[source];
  if (!rule) return null;
  const from = html.indexOf(rule.start);
  if (from < 0) return null;
  const ends = rule.ends.map((mark) => html.indexOf(mark, from)).filter((i) => i > from);
  if (!ends.length) return null;
  const slice = html.slice(from, Math.min(...ends));
  const text = slice.slice(slice.indexOf(">") + 1)
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/?(?:p|div|br|li|ul|ol|h[1-6]|tr|table|section)\b[^>]*>/gi, "\n")
    .replace(/<[^>]*>?/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&#8217;|&#8216;/g, "'").replace(/&#038;|&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/[ \t\r]+/g, " ").replace(/ ?\n[ \n]*/g, "\n").trim();
  return text.length >= Math.max(DETAIL_MIN_CHARS, String(summary ?? "").length * 2) ? text : null;
}

const DETAIL_PAGE_SOURCES = new Set(["ccei", "kocca", "startuprecipe", "s2bridge"]);
// Sources that --all includes even without attachments. s2bridge has no detail deep link, so it is only read when named explicitly.
const CRAWLABLE = new Set(["ccei", "kocca", ...OPT_INS.filter((slug) => slug === "startuprecipe")]);

function readDetail(g, htmlFile, force) {
  const args = [script("fetch_detail_pages.py"), `--source=${g.source}`, `--url=${g.sourceUrl}`, `--summary=${g.summary ?? ""}`];
  const cached = !force && existsSync(htmlFile);
  return python([...args, cached ? `--html-file=${htmlFile}` : `--html-out=${htmlFile}`]);
}

/** Reads the startuprecipe body even without bs4 (CI default runner). null when the source does not apply. */
async function detailWithoutBs4(g, htmlFile) {
  const rule = DETAIL_SOURCES[g.source];
  let url;
  try { url = new URL(g.sourceUrl); } catch { return null; }
  if (!rule || !OPT_INS.includes(g.source) || url.protocol !== "https:" || !rule.host.test(url.hostname)) return null;
  try {
    if (!(await robots.allowed(url.toString()))) return null;
    const got = await guardedFetch(url.toString(), { allowedHosts: ALLOWED_HOSTS, maxRedirects: 0, maxBytes: 5 * 1024 * 1024, timeoutMs: 15_000 });
    if (got.status !== 200) return null;
    await writeFile(htmlFile, got.buffer);
  } catch { return null; }
  await sleep(500);
  const text = detailBodyOf(g.source, await readFile(htmlFile, "utf8"), g.summary);
  return text ? { ok: true, text, meaningful: true, attachments: [], images: [] } : null;
}

async function imageText(g, urls, force) {
  const texts = [];
  let method = null, transient = null;
  for (const [index, url] of urls.slice(0, MAX_IMAGE_OCR).entries()) {
    const ext = EXT(new URL(url).pathname) || "png"; // Vision / tesseract detect the format from the content
    const cacheFile = `${CACHE}/${safeId(g.id)}.img${index}.${ext}`;
    const failed = await guardedDownload(g.source, url, cacheFile, force);
    const out = failed ?? await extractText(cacheFile, ext);
    if (out.ok) { texts.push(out.text); method = out.method; }
    else if (/^(?:net-fail|ocr-unavailable|timeout|error)$/.test(out.code)) transient = out;
  }
  return { text: texts.join("\n\n"), method, transient };
}

/** Announcement without attachments: hidden attachments on the detail page (forms excluded) -> body text -> OCR of images in the body. */
async function verifyDetailPage(g, force, textOnly) {
  if (!DETAIL_PAGE_SOURCES.has(g.source) || (g.source in DETAIL_SOURCES && !OPT_INS.includes(g.source)) || (g.source === "s2bridge" && !OPT_INS.includes(g.source))) return { ok: false, code: "no-attachment", reason: "no attachment" };
  await mkdir(CACHE, { recursive: true });
  const htmlFile = `${CACHE}/${safeId(g.id)}.html`;
  let page = readDetail(g, htmlFile, force);
  if (page.errorCode === "no-bs4") page = await detailWithoutBs4(g, htmlFile) ?? page;
  if (!page.ok) return { ok: false, code: page.errorCode ?? "error", reason: page.error };

  const host = new URL(g.sourceUrl).hostname;
  const detail = { name: `detail page ${host}`, url: g.sourceUrl, ext: "html" };
  const body = page.meaningful ? page.text : "";
  const found = listAttachments({ attachments: page.attachments });
  const files = rankAttachments(found).filter((f) => !isForm(f.name)).slice(0, MAX_CANDIDATES);
  const hit = files.length ? await firstReadable(g, files, (url, file, f) => guardedDownload(g.source, url, file, f), force) : null;
  if (hit?.ok) {
    // A single-poster attachment keeps the detail body next to it.
    const poster = /^(?:png|jpe?g)$/.test(hit.att.ext);
    const text = poster && body ? `${body}\n\n[attachment image OCR]\n${hit.text}` : hit.text;
    return saveExtraction(g, hit.att, hit.cacheFile, text, hit.method, force, textOnly);
  }

  const short = charCount(body) < SHORT_BODY_CHARS;
  const images = short ? await imageText(g, page.images ?? [], force) : { text: "", method: null, transient: null };
  if (charCount(images.text) >= (body ? MIN_TEXT_CHARS : MIN_TEXT_CHARS * 2)) {
    const text = [page.text, "[body image OCR]", images.text].filter(Boolean).join("\n\n");
    return saveExtraction(g, detail, htmlFile, text, images.method, force, textOnly);
  }
  if (body) return saveExtraction(g, detail, htmlFile, body, "html", force, textOnly);
  if (images.transient) return images.transient;
  if (hit) return hit;
  return { ok: false, code: "no-attachment", reason: `detail body ${page.chars ?? 0} chars (summary level) | no notice attachment | forms ${found.length}` };
}

async function verifyOne(g, force, textOnly) {
  const files = candidatesOf(listAttachments(g));
  if (!files.length) return verifyDetailPage(g, force, textOnly);
  const hit = await firstReadable(g, files, download, force);
  return hit.ok ? saveExtraction(g, hit.att, hit.cacheFile, hit.text, hit.method, force, textOnly) : hit;
}

/** Body -> { contact?, seriesKey? } (zero LLM tokens). An empty object when the parser fails: saving the result is never blocked. */
export function sectionTags(text, title = "") {
  try {
    const out = JSON.parse(execFileSync("python3", [script("parse_sections.py"), "-", `--title=${title}`, "--json"],
      { input: String(text ?? ""), encoding: "utf8", maxBuffer: 60e6, timeout: 60_000 }));
    const { phones = [], emails = [], org } = out.contact ?? {};
    // KRGI_STORE_CONTACTS=0 (used in CI) keeps phones / e-mails out of the stored records altogether.
    const keepContact = process.env.KRGI_STORE_CONTACTS !== "0";
    return { ...(keepContact && (phones.length || emails.length || org) ? { contact: out.contact } : {}), ...(out.seriesKey ? { seriesKey: out.seriesKey } : {}) };
  } catch (e) {
    console.log(`  ! section parser failed: ${String(e?.message ?? e).slice(0, 60)}`);
    return {};
  }
}

const LABELS = { html: "detail page", "zip-hwp": "notice ZIP/HWP" };

/** Human-readable provenance of a result, stored in the `evidence` text. */
export function sourceLabelOf(method, ext) {
  const ocr = String(method).startsWith("ocr-");
  if (ext === "html") return `detail page${ocr ? " OCR" : ""}`;
  return `${LABELS[method] ?? `notice ${ext.toUpperCase()}`}${ocr ? " OCR" : ""}`;
}

async function saveExtraction(g, att, cacheFile, text, method, force, textOnly) {
  const fields = extractGrantFields(text, sourceLabelOf(method, att.ext), g);
  // Also keep the full extracted text (same format as archive-cache.mjs). A failure here does not block saving the result.
  try {
    const buffer = await readFile(cacheFile);
    writeExtractedMarkdown(EXTRACTED, {
      id: safeId(g.id), source: g.source, name: att.name, title: g.title, org: g.org, url: att.url, ext: att.ext, bytes: buffer.length, buffer, text, method,
    }, { force });
  } catch (e) { console.log(`  ! could not save extracted text ${safeId(g.id)}: ${String(e?.message ?? e).slice(0, 40)}`); }
  if (!textOnly) {
    await mkdir(VERIFIED, { recursive: true });
    // saveVerifiedRecord carries an existing `llm` field over, so a --force rerun never erases optional LLM output.
    const path = `${VERIFIED}/${safeId(g.id)}.json`;
    const saved = saveVerifiedRecord(path, { id: g.id, verifiedFrom: att.name, fields, method });
    const tags = sectionTags(text, g.title);
    if (Object.keys(tags).length) writeFileSync(path, JSON.stringify({ ...saved, ...tags }, null, 2));
  }
  return { ok: true, method, ext: att.ext, chars: charCount(text), amount: fields.amount, self: fields.selfRatio };
}

/** Explicit targets (positional · --id= · --ids-file=). null when none given, [] when given but empty: an empty list never widens to "all". */
export function targetIds(argv, read) {
  const positional = argv.filter((a) => !a.startsWith("--"));
  const inline = argValue(argv, "id");
  const file = argValue(argv, "ids-file");
  if (!positional.length && inline == null && file == null) return null;
  const listed = [...positional, ...(inline ?? "").split(","), ...(file ? readIdsFile(file, read) : [])];
  return [...new Set(listed.map((v) => v.trim()).filter(Boolean))];
}

async function main() {
  const argv = process.argv.slice(2);
  const force = argv.includes("--force");
  const skipVerified = argv.includes("--skip-verified");
  const textOnly = argv.includes("--text-only");
  const logPath = argValue(argv, "log");
  const limit = Number((argv.find((a) => a.startsWith("--limit=")) ?? "").split("=")[1] || 0);
  const { grants } = JSON.parse(await readFile(PATHS.grants, "utf8"));
  const byId = new Map(grants.map((g) => [g.id, g]));

  const targets = targetIds(argv);
  let ids = targets ?? [];
  if (targets) { /* an explicit list wins over scope options such as --all */ }
  else if (argv.includes("--all")) ids = grants.filter((g) => pickNotice(g) != null || CRAWLABLE.has(g.source)).map((g) => g.id);
  if (!ids.length && !targets && argv.includes("--all")) { console.log("nothing to parse: no announcement in this run has an attachment or a crawlable detail page"); process.exit(0); }
  if (!ids.length) { console.error("no targets. Pass --all, <id>, --id=... or --ids-file=..."); process.exit(1); }

  // An existing file does not mean "skip": a minimal record that only holds LLM output (verifiedFrom=null, verified=false) still needs attachment parsing.
  // Permanent failures (extractMeta) are not retried without --force. --text-only leaves verified records alone and only fills the extracted text.
  const pending = pendingIds(ids, { force, skipVerified: skipVerified && !textOnly, read: (id) => readRecord(`${VERIFIED}/${safeId(id)}.json`) });
  ids = pending.ids;
  if (textOnly && !force) ids = ids.filter((id) => !existsSync(`${EXTRACTED}/${safeId(id)}.md`));
  const skipNote = `${pending.verified ? ` (${pending.verified} already verified, skipped)` : ""}${pending.final ? ` (${pending.final} permanent failures, skipped)` : ""}`;
  if (!ids.length) {
    console.log(`nothing new to parse${skipNote}`);
    return;
  }
  if (limit) ids = ids.slice(0, limit);

  console.log(`parsing ${ids.length} announcements${skipNote}${textOnly ? " | text only" : ""} (HWP via rhwp, PDF/ZIP/Office/images via ocr_and_extract.py, zero LLM tokens)\n`);
  const log = [];
  let ok = 0, amt = 0, fail = 0, final = 0;
  for (const id of ids) {
    const g = byId.get(id);
    if (!g) { console.log(`- ${id.slice(-10)} (not in grants.json)`); continue; }
    let r;
    try { r = await verifyOne(g, force, textOnly); } catch (e) { r = { ok: false, code: "error", reason: String(e?.message ?? e).slice(0, 80) }; } // one failure must not kill the whole batch
    if (r.ok) {
      ok++; if (r.amount != null) amt++;
      console.log(`ok  ${id.slice(-10)} [${r.method}] ${r.amount != null ? `${r.amount} x10k KRW` : "no amount"} | ${(g.title || "").slice(0, 30)}`);
      log.push({ id, source: g.source, ok: true, method: r.method, ext: r.ext, chars: r.chars });
    } else {
      fail++;
      let status = null;
      if (!textOnly) {
        await mkdir(VERIFIED, { recursive: true });
        status = saveFailure(`${VERIFIED}/${safeId(id)}.json`, id, r.code, r.reason).extractMeta?.status ?? null;
      }
      if (status) final++;
      console.log(`ERR ${id.slice(-10)} [${r.code}${status ? `->${status}` : ""}] ${(g.title || "").slice(0, 26)}`);
      log.push({ id, source: g.source, ok: false, code: r.code, reason: r.reason, status });
    }
  }
  if (logPath) await writeFile(logPath, JSON.stringify(log, null, 2));
  console.log(`\nparsed ${ok} | with amount ${amt} | failed / no attachment ${fail} (permanent ${final})${skipNote} -> ${VERIFIED}/  (next: node src/export-dataset.mjs)`);
}

// main() only when run directly - tests import targetIds and friends.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error("verify-batch failed:", e); process.exit(1); });
}
