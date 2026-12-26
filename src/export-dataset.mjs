#!/usr/bin/env node
// Public dataset exporter.
//
//   node src/export-dataset.mjs [--data-dir=./data] [--dataset-dir=./dataset] [--sources=a,b] [--include-llm] [--ndjson]
//
// Reads <data>/grants.json (+ optional <data>/verified/*.json) and writes
//   <dataset>/announcements.json         all records
//   <dataset>/by-source/<source>.ndjson  one file per source (with --ndjson, on by default)
//   <dataset>/NOTICE.md                  data terms and attribution (generated)
//
// The export is an ALLOWLIST: every exported field is copied by name. Anything not listed below is dropped.
//
//   Exported:     id, source, sourceUrl, title, org, category, region, target, kind, postedAt, deadline,
//                 the summary provided by the source API, attachment {name, url} links, terms,
//                 deterministic parsed condition fields (conditions), organisation name of the contact block.
//   Never exported: raw API payloads, attachment text, extracted sections, e-mail addresses, phone numbers,
//                 person names, the self-funding / obligation breakdown fields, quotes copied from notices.
//   LLM output:   excluded unless --include-llm is passed; then it lives in its own group marked "extraction": "llm".
//
// Provenance: every field group carries "extraction": "deterministic" | "llm".

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { argValue, resolvePaths, selectedSources } from "./lib/config.mjs";
import { createGates } from "./lib/conditions.mjs";
import { safeId } from "./verified-store.mjs";

export const SCHEMA_VERSION = "1.0";

/** Terms attached to every record, by source. Keep in sync with docs/SOURCES.md and NOTICE. */
export const TERMS = {
  bizinfo: "bizinfo: non-commercial use only",
  "bizinfo-event": "bizinfo: non-commercial use only",
  kstartup: "data.go.kr: 이용허락범위 제한 없음",
  gov24: "data.go.kr: 이용허락범위 제한 없음",
  mss24: "data.go.kr: 이용허락범위 제한 없음",
  ccei: "unverified: see the source site's terms (docs/SOURCES.md)",
  kocca: "unverified: see the source site's terms (docs/SOURCES.md)",
  s2bridge: "unverified: see the source site's terms (docs/SOURCES.md)",
  startuprecipe: "unverified: see the source site's terms (docs/SOURCES.md)",
};

const SUPPORT_FORM_CODES = {
  "현금보조": "cash-grant", "비용보전": "cost-reimbursement", "바우처": "voucher",
  "융자·보증": "loan-guarantee", "현물·공간": "in-kind-space", "행사·교육": "event-education",
};

// -- Redaction -----------------------------------------------------------------
const EMAIL = /[A-Za-z0-9][\w.+-]*@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const PHONE = /(?<![\d.])(?:\+?82[-. ]?)?\(?0\d{1,2}\)?[-. )]\s*\d{3,4}[-. ]\s*\d{4}(?!\d)|(?<![\d.,-])1[5-9]\d{2}[-. ]\d{4}(?!\d)/g;
// A contact label and the short clause that follows it (names and numbers live there).
const CONTACT_CLAUSE = /(?:문의\s*(?:처|사항)?|담당\s*자|담당\s*부서|연락\s*처|(?<![A-Za-z])(?:Tel|TEL|Fax|FAX|E-?mail|e-?mail)(?![A-Za-z])|이메일|팩스|전화)\s*[:：)\]]?[^.;·※□○▶\n]{0,60}/g;

/**
 * Remove contact data from free text: e-mails, phone numbers and the clause that follows a contact label
 * (where person names appear). Best effort for free text; structured contact fields are never exported at all.
 */
export function redactContacts(text) {
  if (typeof text !== "string") return text;
  return text
    .replace(CONTACT_CLAUSE, " ")
    .replace(EMAIL, " ")
    .replace(PHONE, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/** True when a string still contains an e-mail address or a phone number. Used as an output assertion. */
export function hasContactPattern(text) {
  EMAIL.lastIndex = 0;
  PHONE.lastIndex = 0;
  return EMAIL.test(text) || PHONE.test(text);
}

// -- Field groups ---------------------------------------------------------------
const GATES = createGates();
const str = (v, max = 400) => (typeof v === "string" && v.trim() ? redactContacts(v).slice(0, max) : null);
const bool = (v) => (typeof v === "boolean" ? v : undefined);

/** Organisation name only (no department, person, phone or e-mail). The value comes from parse_sections.py ORG_RE. */
const ORG_NAME = /^[가-힣A-Za-z0-9·ㆍ()\s]{2,40}$/;
function contactOrg(contact) {
  const org = typeof contact?.org === "string" ? contact.org.trim() : "";
  return ORG_NAME.test(org) && !hasContactPattern(org) ? org : null;
}

/** Deterministic condition fields parsed from the attachment / detail page text. Allowlist copy. */
export function conditionsOf(verified) {
  if (!verified || typeof verified !== "object") return null;
  const out = { extraction: "deterministic" };
  const method = verified.extractMeta?.method ?? null;
  if (method) out.textSource = String(method).replace(/^ocr-.*/, "ocr");
  if (Number.isFinite(verified.amount)) out.supportAmountKrw = Math.round(verified.amount * 10000);
  if (verified.amountUnit === "per-company" || verified.amountUnit === "per-consortium") out.amountUnit = verified.amountUnit;
  if (SUPPORT_FORM_CODES[verified.supportForm]) out.supportForm = SUPPORT_FORM_CODES[verified.supportForm];
  if (verified.periodStart) out.periodStart = verified.periodStart;
  if (verified.deadline) out.periodEnd = verified.deadline;
  if (["hard", "conditional", "soft", "none"].includes(verified.regionRule)) {
    const evidence = str(verified.regionEvidence, 90);
    const sidos = evidence ? GATES.placesIn(evidence).sidos : [];
    out.region = { rule: verified.regionRule, ...(sidos.length ? { sidos } : {}), ...(evidence ? { evidence } : {}) };
  }
  if (bool(verified.requiresBusinessRegistration) !== undefined) out.businessRegistrationRequired = verified.requiresBusinessRegistration;
  if (verified.preStartupAllowed === true) out.preStartupAllowed = true;
  const age = verified.businessAge;
  if (age && Number.isFinite(age.years)) {
    out.businessAge = { years: age.years, relation: age.relation === "at-least" ? "at-least" : "within", ...(age.exclusive ? { exclusive: true } : {}) };
  }
  if (Array.isArray(verified.applicantTypes) && verified.applicantTypes.length) {
    out.applicantTypes = verified.applicantTypes.filter((t) => typeof t === "string").slice(0, 8);
  }
  if (Array.isArray(verified.preconditions) && verified.preconditions.length) {
    out.preconditions = verified.preconditions
      .map((p) => ({ kind: str(p?.kind, 40), text: str(p?.text, 90) }))
      .filter((p) => p.kind)
      .slice(0, 10);
  }
  const guide = verified.guide ?? {};
  if (Array.isArray(guide.exclusions) && guide.exclusions.length) out.exclusionTags = guide.exclusions.slice(0, 8).map(String);
  if (Array.isArray(guide.requiredDocs) && guide.requiredDocs.length) out.requiredDocTags = guide.requiredDocs.slice(0, 10).map(String);
  return Object.keys(out).length > 1 ? out : null;
}

/** Optional LLM group. Quotes copied from the notice are NOT exported. */
export function llmGroupOf(verified) {
  const llm = verified?.llm;
  if (!llm || typeof llm !== "object") return null;
  const out = {
    extraction: "llm",
    provider: str(llm.provider, 20), model: str(llm.model, 60), promptVersion: str(llm.promptVersion, 30),
    extractedAt: str(llm.extractedAt, 40),
  };
  if (Array.isArray(llm.applicantTypes) && llm.applicantTypes.length) out.applicantTypes = llm.applicantTypes.map(String).slice(0, 8);
  if (bool(llm.requiresBusinessRegistration) !== undefined) out.businessRegistrationRequired = llm.requiresBusinessRegistration;
  if (llm.industryExclusive === true) {
    out.industryExclusive = true;
    if (llm.targetIndustries?.length) out.targetIndustries = llm.targetIndustries.map((v) => str(v, 40)).filter(Boolean).slice(0, 8);
    if (llm.industryCodes?.length) out.industryCodes = llm.industryCodes.map(String).slice(0, 8);
  }
  if (SUPPORT_FORM_CODES[llm.supportForm]) out.supportForm = SUPPORT_FORM_CODES[llm.supportForm];
  if (bool(llm.isPerCompanyCashGrant) !== undefined) out.isPerCompanyCashGrant = llm.isPerCompanyCashGrant;
  if (llm.isNonGrantNotice === true) out.isNonGrantNotice = true;
  if (Array.isArray(llm.preconditions) && llm.preconditions.length) {
    out.preconditions = llm.preconditions
      .map((p) => ({ kind: str(p?.kind, 40), text: str(p?.text, 90), hard: p?.hard === true }))
      .filter((p) => p.kind)
      .slice(0, 10);
  }
  if (Array.isArray(llm.excludedTargets) && llm.excludedTargets.length) {
    out.excludedTargets = llm.excludedTargets.map((e) => str(e?.text, 90)).filter(Boolean).slice(0, 10);
  }
  return out;
}

// Query parameters that carry per-request download credentials issued by the source (e.g. bizinfo's signed
// `downloadToken`). They are not ours to republish and expire anyway, so they are stripped from public links.
const CREDENTIAL_PARAMS = /^(downloadtoken|token|access_?token|auth|signature|sig|expires|x-amz-.*)$/i;

/** Remove credential-like query parameters from a URL; returns null when the URL cannot be parsed. */
export function stripCredentialParams(raw) {
  let u;
  try { u = new URL(raw); } catch { return null; }
  for (const key of [...u.searchParams.keys()]) if (CREDENTIAL_PARAMS.test(key)) u.searchParams.delete(key);
  return u.toString();
}

const attachmentsOf = (list) =>
  (Array.isArray(list) ? list : [])
    .flatMap((a) => {
      const names = String(a?.name ?? "").split("@");
      const urls = String(a?.url ?? "").split("@");
      return Array.from({ length: Math.max(names.length, urls.length) }, (_, i) => ({
        name: str((names[i] ?? names[0] ?? "").trim(), 200), url: (urls[i] ?? urls[0] ?? "").trim() || null,
      }));
    })
    .filter((a) => a.url && /^https?:\/\//i.test(a.url))
    .map((a) => ({ ...a, url: stripCredentialParams(a.url) }))
    .filter((a) => a.url)
    .slice(0, 20);

/** One public record. Pure function over a grant (grants.json entry) and its optional verified record. */
export function recordOf(grant, verified, { includeLlm = false } = {}) {
  const record = {
    id: String(grant.id),
    source: String(grant.source),
    sourceUrl: typeof grant.sourceUrl === "string" ? grant.sourceUrl : null,
    title: str(grant.title, 300),
    org: str(grant.org, 120),
    category: str(grant.category, 120),
    region: str(grant.region, 120),
    target: str(grant.target, 300),
    kind: grant.kind === "event" ? "event" : "program",
    postedAt: grant.postedAt ?? null,
    deadline: grant.deadline ?? null,
    summary: str(grant.summary, 4000),
    attachments: attachmentsOf(grant.attachments),
    terms: TERMS[grant.source] ?? "unverified: see docs/SOURCES.md",
    // Provenance of the fields above: a deterministic field mapping of the source API / feed, no model involved.
    extraction: "deterministic",
  };
  const conditions = conditionsOf(verified);
  if (conditions) record.conditions = conditions;
  const org = contactOrg(verified?.contact);
  if (org) record.contact = { extraction: "deterministic", org };
  if (includeLlm) {
    const llm = llmGroupOf(verified);
    if (llm) record.llm = llm;
  }
  return record;
}

/**
 * Build the dataset object. `readVerified(id)` returns the verified record or null.
 * @param {{ collectedAt?: string, grants: any[] }} input
 */
export function buildDataset(input, readVerified, { includeLlm = false, sources = null, now = new Date() } = {}) {
  const records = (input.grants ?? [])
    .filter((g) => g?.id && g?.source && (!sources || sources.includes(g.source)))
    .map((g) => recordOf(g, readVerified(g.id), { includeLlm }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const bySource = {};
  for (const r of records) bySource[r.source] = (bySource[r.source] ?? 0) + 1;
  return {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: now.toISOString(),
    collectedAt: input.collectedAt ?? null,
    includesLlmFields: includeLlm,
    count: records.length,
    bySource,
    terms: Object.fromEntries(Object.keys(bySource).map((s) => [s, TERMS[s] ?? "unverified: see docs/SOURCES.md"])),
    announcements: records,
  };
}

/**
 * Carry forward the records of sources that failed in this run (0 records now) from the previous published dataset,
 * so a temporary outage of one API does not wipe that source from the public snapshot. Pure function.
 * `expected` lists the sources this run tried; only those are carried.
 */
export function carryForward(dataset, previous, expected) {
  if (!previous || !Array.isArray(previous.announcements)) return dataset;
  const carried = {};
  const extra = [];
  for (const source of expected) {
    if (dataset.bySource[source]) continue;
    const old = previous.announcements.filter((r) => r?.source === source);
    if (!old.length) continue;
    extra.push(...old);
    carried[source] = previous.generatedAt ?? null;
  }
  if (!extra.length) return dataset;
  const announcements = [...dataset.announcements, ...extra].sort((a, b) => a.id.localeCompare(b.id));
  const bySource = {};
  for (const r of announcements) bySource[r.source] = (bySource[r.source] ?? 0) + 1;
  return {
    ...dataset,
    count: announcements.length,
    bySource,
    terms: Object.fromEntries(Object.keys(bySource).map((s) => [s, TERMS[s] ?? "unverified: see docs/SOURCES.md"])),
    carriedSources: carried,
    announcements,
  };
}

/** Output assertion: no e-mail address or phone number may remain in any exported value (URLs are skipped: ids and paths there are not contact data). */
export function assertNoContactData(dataset) {
  const walk = (value, key) => {
    if (typeof value === "string") {
      if (key !== "url" && key !== "sourceUrl" && hasContactPattern(value)) {
        throw new Error(`contact-like pattern left in "${key}" (${value.slice(0, 3)}...): refusing to write`);
      }
    } else if (Array.isArray(value)) value.forEach((v) => walk(v, key));
    else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) walk(v, k);
  };
  walk(dataset, "");
}

const NOTICE_TEXT = (dataset) => `# Data notice

This directory is generated by kr-grant-ingest (schema ${dataset.schemaVersion}, ${dataset.count} announcements).
It contains metadata and links only: no attachment text, no contact persons.

Terms by source (also stored in every record's \`terms\` field):

${Object.entries(dataset.terms).map(([s, t]) => `- ${s}: ${t}`).join("\n")}

- bizinfo records: the bizinfo (기업마당) member terms prohibit commercial use without prior consent. Use these records for non-commercial purposes only.
- data.go.kr records: published by the data.go.kr portal as "이용허락범위 제한 없음" (no restriction on the licence scope).
- Attachments (HWP / PDF / images) are copyrighted by the issuing agencies. Only links are included; the files are not redistributed.
- Fields marked "extraction": "llm" (only present when the exporter was run with --include-llm) are model output and may be wrong.

See docs/SCHEMA.md and docs/SOURCES.md in the code repository for details.
`;

/** GitHub Actions annotations for sources whose records are older than this run. */
export function staleSourceWarnings(carriedSources = {}) {
  return Object.entries(carriedSources).map(
    ([source, at]) => `::warning title=Stale source::${source} was not collected in this run; records come from the snapshot of ${at ?? "an unknown time"}.`,
  );
}

function main() {
  const argv = process.argv.slice(2);
  const paths = resolvePaths({ argv });
  if (!existsSync(paths.grants)) {
    console.error(`input not found: ${paths.grants} (run src/ingest.mjs first)`);
    process.exit(1);
  }
  const input = JSON.parse(readFileSync(paths.grants, "utf8"));
  const sources = selectedSources({ argv }) ?? (argValue(argv, "export-sources")?.split(",") ?? null);
  const includeLlm = argv.includes("--include-llm");
  const readVerified = (id) => {
    try { return JSON.parse(readFileSync(`${paths.verified}/${safeId(id)}.json`, "utf8")); } catch { return null; }
  };
  let dataset = buildDataset(input, readVerified, { includeLlm, sources });
  const carryFrom = argValue(argv, "carry-from");
  if (carryFrom && existsSync(carryFrom)) {
    let previous = null;
    try { previous = JSON.parse(readFileSync(carryFrom, "utf8")); } catch { console.log(`  (carry-from ignored: ${carryFrom} is not valid JSON)`); }
    const expected = sources ?? Object.keys(previous?.bySource ?? {});
    dataset = carryForward(dataset, previous, expected);
    for (const [s, at] of Object.entries(dataset.carriedSources ?? {})) console.log(`  carried ${s} from the previous snapshot (${at})`);
    if (process.env.GITHUB_ACTIONS === "true") for (const w of staleSourceWarnings(dataset.carriedSources)) console.log(w);
  }
  assertNoContactData(dataset);

  mkdirSync(`${paths.datasetDir}/by-source`, { recursive: true });
  writeFileSync(`${paths.datasetDir}/announcements.json`, JSON.stringify(dataset, null, 2) + "\n");
  if (!argv.includes("--no-ndjson")) {
    for (const source of Object.keys(dataset.bySource)) {
      const lines = dataset.announcements.filter((r) => r.source === source).map((r) => JSON.stringify(r));
      writeFileSync(`${paths.datasetDir}/by-source/${source}.ndjson`, lines.join("\n") + "\n");
    }
  }
  writeFileSync(`${paths.datasetDir}/NOTICE.md`, NOTICE_TEXT(dataset));
  console.log(`dataset: ${dataset.count} announcements${includeLlm ? " (with LLM fields)" : ""} -> ${paths.datasetDir}/announcements.json`);
  console.log(`  by source: ${Object.entries(dataset.bySource).map(([k, v]) => `${k} ${v}`).join(" | ") || "(none)"}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try { main(); } catch (e) { console.error("export failed:", e.message); process.exit(1); }
}
