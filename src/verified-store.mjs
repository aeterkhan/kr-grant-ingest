// Shared helpers to read and write <data>/verified/<id>.json and <data>/extracted/<id>.md.
// verify-batch.mjs (attachment parsing) and extract-llm.mjs (optional LLM extraction) use the same rules.
// No heavy dependencies (rhwp wasm etc.), so tests import this module directly.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";

export const safeId = (id) => String(id).replace(/[^\w.-]/g, "_");

/**
 * Was this record built by actually reading the attachment notice?
 * A minimal record that only holds `llm` ({ id, verified:false, verifiedFrom:null, llm }) is not a real
 * verification, so its existence must not make --skip-verified skip the attachment step.
 */
export const isRealVerification = (record) => Boolean(record) && (record.verifiedFrom != null || record.verified === true);

/** True when the file exists and is a real verification record. Unreadable -> false (so it is retried). */
export function isRealVerificationFile(path) {
  if (!existsSync(path)) return false;
  try {
    return isRealVerification(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return false;
  }
}

/** Minimal record that only carries LLM extraction output. */
export const minimalRecord = (id) => ({ id, verified: false, verifiedFrom: null });

// -- Extraction attempt log (extractMeta) and permanent-failure skipping --
// status: ok, ocr, no-attachment, permanent-fail. An extractMeta without status is "a failure worth retrying".
export const FINAL_STATUSES = ["permanent-fail", "no-attachment"];
export const MAX_ATTEMPTS = 3;
// Final after one attempt: deleted file, encrypted file, empty image (OCR really ran).
const FINAL_AT_ONCE = /^(?:http-404|http-410|encrypted|empty)$/;
// Final after MAX_ATTEMPTS identical results. Environment problems (network, 5xx, missing OCR tools) are not listed here.
const FINAL_AFTER_RETRIES = /^(?:corrupt|unsupported|unsafe|html-response|extract|empty-hwp|blocked|blocked-robots)$/;

export function failureMeta(previous, code, reason = "", now = new Date()) {
  const attempts = (previous?.attempts ?? 0) + 1;
  const status = code === "no-attachment" ? "no-attachment"
    : FINAL_AT_ONCE.test(code) || (FINAL_AFTER_RETRIES.test(code) && attempts >= MAX_ATTEMPTS) ? "permanent-fail"
      : null;
  return {
    ...(status ? { status } : {}), method: null, attempts, lastAttemptAt: now.toISOString(),
    reason: `${code}${reason ? `: ${reason}` : ""}`.slice(0, 160),
  };
}

export function successMeta(previous, method, now = new Date()) {
  return { status: String(method).startsWith("ocr-") ? "ocr" : "ok", method, attempts: (previous?.attempts ?? 0) + 1, lastAttemptAt: now.toISOString() };
}

export const readRecord = (path) => {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
};

/** Confirmed permanent failure: not retried without --force. */
export const isFinalFailure = (record) => !isRealVerification(record) && FINAL_STATUSES.includes(record?.extractMeta?.status);

/** Keep only ids that still need attachment parsing: everything with force, otherwise minus permanent failures (and, with skipVerified, minus already verified). */
export function pendingIds(ids, { read, force = false, skipVerified = false }) {
  const out = { ids: [], verified: 0, final: 0 };
  for (const id of ids) {
    const record = force ? null : read(id);
    if (record && isFinalFailure(record)) out.final++;
    else if (record && skipVerified && isRealVerification(record)) out.verified++;
    else out.ids.push(id);
  }
  return out;
}

/** Record a failure. Real verification records are never touched. */
export function saveFailure(path, id, code, reason, now) {
  const record = readRecord(path) ?? minimalRecord(id);
  if (isRealVerification(record)) return record;
  const out = { ...record, extractMeta: failureMeta(record.extractMeta, code, reason, now) };
  writeFileSync(path, JSON.stringify(out, null, 2));
  return out;
}

/** Save a parsing result. An existing `llm` field in the same file is preserved; with `method` the extraction log is written as well. */
export function saveVerifiedRecord(path, { id, verifiedFrom, fields, method = null }) {
  const previous = readRecord(path);
  const llm = previous?.llm ?? null;
  const ocr = String(method ?? "").startsWith("ocr-");
  const out = {
    id, verifiedFrom: `${ocr ? "ocr:" : ""}${verifiedFrom ?? ""}`.slice(0, 60), ...fields,
    ...(ocr ? { extractMethod: "ocr" } : {}),
    ...(method ? { extractMeta: successMeta(previous?.extractMeta, method) } : {}),
    ...(llm ? { llm } : {}),
  };
  writeFileSync(path, JSON.stringify(out, null, 2));
  return out;
}

/**
 * Full extracted text of a notice (same header format as archive-cache.mjs). extract-llm reads what follows `\n---\n` as the body.
 * An existing file for the same id is only overwritten with force.
 */
export function writeExtractedMarkdown(dir, { id, source = "", name = "", title = "", org = "", url = "", ext = "", bytes = 0, buffer, text, method = "" }, { force = false } = {}) {
  const path = `${dir}/${safeId(id)}.md`;
  if (!force && existsSync(path)) return { path, written: false };
  const body = String(text ?? "").replace(/\n{3,}/g, "\n\n").trim();
  if (!body) return { path, written: false };
  const sha = createHash("sha256").update(buffer ?? "").digest("hex");
  const header =
    `<!-- id: ${safeId(id)} | source: ${source} | file: ${name} -->\n# ${title || safeId(id)}\n\n` +
    `- org: ${org}\n- origin: ${url || "(no URL / orphan)"}\n- file: ${name} (${ext}, ${bytes || buffer?.length || 0} bytes)\n- sha256: ${sha}\n` +
    `${method ? `- method: ${method}\n` : ""}\n---\n\n`;
  mkdirSync(dir, { recursive: true });
  writeFileSync(path, header + body);
  return { path, written: true };
}
