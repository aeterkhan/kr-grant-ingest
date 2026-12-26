#!/usr/bin/env node
// kr-grant-ingest - collect announcement metadata from public APIs and (robots.txt-checked) sites.
//
// Default sources: bizinfo (support programs + events), K-Startup (data.go.kr 15125364),
// Subsidy24 (data.go.kr 15113968), SMEs24 (data.go.kr 15113191, endpoint via env), CCEI, KOCCA.
// Opt-in sources (disabled by default): s2bridge, startuprecipe. See README and docs/SOURCES.md.
//
//   node src/ingest.mjs                      # no keys: only the key-less sources (CCEI, KOCCA) run
//   BIZINFO_CRTFC_KEY=... DATA_GO_KR_SERVICE_KEY=... node src/ingest.mjs
//   node src/ingest.mjs --sources=bizinfo,kstartup --data-dir=./data
//   KRGI_ENABLE_S2BRIDGE=1 node src/ingest.mjs --sources=s2bridge
//
// Output: <data-dir>/grants.json  ({ collectedAt, count, grants: CanonicalGrant[] }). Node 20+ (global fetch).
// Keys are read from the environment or from a local .env file (see .env.example). Nothing is ever printed.

import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { SOURCES, UA, loadDotEnv, optInEnabled, resolvePaths, selectedSources, sleep } from "./lib/config.mjs";
import { assertSafeUrl } from "./lib/ssrf.mjs";
import { fetchCCEI } from "./sources/ccei.mjs";
import { fetchKocca } from "./sources/kocca.mjs";
import { fetchS2Bridge } from "./sources/s2bridge.mjs";
import { fetchStartupRecipe } from "./sources/startuprecipe.mjs";

const log = (...a) => console.log(...a);

/** @typedef {{name:string|null,url:string|null}} Attachment */
/** @typedef {{id:string,source:string,sourceUrl:string|null,title:string|null,org:string|null,category:string|null,region:string|null,target:string|null,kind:"program"|"event",deadline:string|null,postedAt:string|null,summary:string|null,attachments:Attachment[],raw:any}} CanonicalGrant */

// -- Shared normalisation helpers --
/** "20260716" | "2026.07.16" | "2026-07-16" -> "2026-07-16" (null when unparsable) */
export function isoDate(s) {
  if (!s) return null;
  const m = String(s).trim().replace(/\./g, "-").match(/(\d{4})-?(\d{2})-?(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}
/** "A ~ B" (start ~ deadline) -> [start, deadline]; a single or one-sided value is completed */
export function splitRange(s) {
  if (!s) return [null, null];
  const p = String(s).split("~").map((x) => x.trim());
  if (p.length === 1) { const d = isoDate(p[0]); return [d, d]; }
  return [isoDate(p[0]), isoDate(p[1]) ?? isoDate(p[0])];
}
/** Strip HTML tags and entities from an announcement body -> plain-text summary */
export function stripHtml(s) {
  if (!s || typeof s !== "string") return null;
  return s.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ").trim() || null;
}
/** [name, url] pairs -> attachment array (empty entries dropped). Notice / form files (HWP/PDF) are the source of eligibility details. */
function attachmentsOf(...pairs) {
  return pairs.filter(([name, url]) => name || url).map(([name, url]) => ({ name: name ?? null, url: url ?? null }));
}

// ----------------------------------------------
// Source: bizinfo support programs (own API key crtfcKey). Official API, robots.txt does not apply.
// ----------------------------------------------
const BIZINFO_BASE = "https://www.bizinfo.go.kr";

/** fetch() with a few retries on network errors and 5xx (official APIs drop connections from CI runners now and then). */
async function fetchRetry(url, opts, tries = 3) {
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(url, opts);
      if (res.status < 500 || i >= tries) return res;
    } catch (e) {
      if (i >= tries) throw e;
    }
    await sleep(2000 * i);
  }
}

async function fetchBizinfo(env, count) {
  const url = new URL(`${BIZINFO_BASE}/uss/rss/bizinfoApi.do`);
  url.searchParams.set("crtfcKey", env.BIZINFO_CRTFC_KEY);
  url.searchParams.set("dataType", "json");
  url.searchParams.set("searchCnt", String(count));
  const res = await fetchRetry(url, { headers: UA });
  const json = await res.json().catch(() => ({}));
  if (json.reqErr) throw new Error(`bizinfo authentication error: ${json.reqErr} (check BIZINFO_CRTFC_KEY)`);
  const items = json.jsonArray ?? json.items ?? json.item ?? (Array.isArray(json) ? json : []);
  return items.map(normalizeBizinfo);
}

/** @returns {CanonicalGrant} bizinfo support program (mapping verified against live responses, 2026-06) */
export function normalizeBizinfo(it) {
  const id = it.pblancId ?? it.pblancNm ?? JSON.stringify(it).slice(0, 40);
  // The deadline is not a single field: it sits in the combined "start ~ end" string reqstBeginEndDe.
  const [begin, end] = splitRange(it.reqstBeginEndDe);
  return {
    id: `bizinfo:${id}`,
    source: "bizinfo",
    sourceUrl: it.pblancUrl ?? it.rceptEngnHmpgUrl ?? it.link ?? null,
    title: it.pblancNm ?? null,
    org: it.excInsttNm ?? it.jrsdInsttNm ?? null, // executing agency first (jrsdInsttNm is used as region)
    category: it.pldirSportRealmLclasCodeNm ?? it.lclasNm ?? null,
    region: it.jrsdInsttNm ?? null,
    target: it.trgetNm ?? null,
    kind: "program",
    deadline: end ?? isoDate(it.reqstEndDe) ?? null,
    postedAt: isoDate(it.creatPnttm) ?? begin ?? isoDate(it.registDt) ?? null,
    summary: stripHtml(it.bsnsSumryCn),
    // notice file (pdf/hwp) + application forms (hwp/xlsx): the source of eligibility details
    attachments: attachmentsOf([it.printFileNm, it.printFlpthNm], [it.fileNm, it.flpthNm]),
    raw: it,
  };
}

// ----------------------------------------------
// Source: bizinfo events / seminars (bizinfoEventApi, own key). Education, briefings, fairs.
// ----------------------------------------------
async function fetchBizinfoEvent(env, count) {
  const url = new URL(`${BIZINFO_BASE}/uss/rss/bizinfoEventApi.do`);
  url.searchParams.set("crtfcKey", env.BIZINFO_EVENT_KEY);
  url.searchParams.set("dataType", "json");
  url.searchParams.set("searchCnt", String(count));
  const res = await fetchRetry(url, { headers: UA });
  const json = await res.json().catch(() => ({}));
  if (json.reqErr) throw new Error(`bizinfo event authentication error: ${json.reqErr} (check BIZINFO_EVENT_KEY)`);
  const items = json.jsonArray ?? json.items ?? json.item ?? (Array.isArray(json) ? json : []);
  return items.map(normalizeBizinfoEvent);
}

/** @returns {CanonicalGrant} bizinfo event (mapping verified against live responses, 2026-06) */
export function normalizeBizinfoEvent(it) {
  const id = it.eventInfoId ?? it.nttNm ?? JSON.stringify(it).slice(0, 40);
  const [, runEnd] = splitRange(it.eventBeginEndDe); // event period YYYYMMDD~
  return {
    id: `bizinfo-event:${id}`,
    source: "bizinfo-event",
    sourceUrl: it.bizinfoUrl ? `${BIZINFO_BASE}${it.bizinfoUrl}` : (it.orginlUrlAdres ?? null),
    title: it.nttNm ?? null,
    org: it.originEngnNm ?? null,
    category: it.pldirSportRealmLclasCodeNm ?? null,
    region: it.areaNm ?? null,
    target: it.eventInfoTyNm ?? null, // event type: education / briefing / fair ...
    kind: "event",
    deadline: isoDate(it.rceptPd) ?? runEnd ?? null, // registration deadline (rceptPd "~date") first
    postedAt: isoDate(it.registDe) ?? null,
    summary: stripHtml(it.nttCn),
    attachments: attachmentsOf([it.printFileNm, it.printFlpthNm]),
    raw: it,
  };
}

// ----------------------------------------------
// data.go.kr shared pager (odcloud/REST: serviceKey + page/perPage, response {data:[...], totalCount}).
// ----------------------------------------------
async function fetchOdcloudPaged(base, key, { perPage = 100, maxItems, extra = {}, label = "" } = {}) {
  const out = [];
  for (let page = 1; out.length < maxItems; page++) {
    const url = new URL(base);
    url.searchParams.set("serviceKey", key);
    url.searchParams.set("page", String(page));
    url.searchParams.set("perPage", String(perPage));
    url.searchParams.set("returnType", "json");
    for (const [k, v] of Object.entries(extra)) url.searchParams.set(k, String(v));
    const res = await fetchRetry(url, { headers: UA });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { throw new Error(`${label}: non-JSON response (check endpoint / key activation)`); }
    const data = json.data ?? json.items ?? [];
    if (!Array.isArray(data) || data.length === 0) break;
    out.push(...data);
    const total = json.totalCount ?? json.matchCount ?? out.length;
    if (out.length >= total) break;
    await sleep(150); // rate limit (politeness)
  }
  return out.slice(0, maxItems);
}

// ----------------------------------------------
// Source: K-Startup / Korea Institute of Startup & Entrepreneurship Development (data.go.kr 15125364).
//   Base: apis.data.go.kr/B552735/kisedKstartupService02: announcements + integrated-program overviews.
//   (The portal moved to the 02 operations in 2026; keys issued for 15125364 are rejected by the 01 paths.)
// ----------------------------------------------
async function fetchKStartup(env, count) {
  const announce = env.KSTARTUP_ENDPOINT || "https://apis.data.go.kr/B552735/kisedKstartupService02/getAnnouncementInformation02";
  const integrated = env.KSTARTUP_BIZ_ENDPOINT || "https://apis.data.go.kr/B552735/kisedKstartupService02/getBusinessInformation02";
  const key = env.DATA_GO_KR_SERVICE_KEY;
  const ann = await fetchOdcloudPaged(announce, key, { maxItems: count, label: "K-Startup announcements" });
  let biz = [];
  try {
    biz = await fetchOdcloudPaged(integrated, key, { maxItems: count, label: "K-Startup integrated announcements" });
  } catch (e) { log(`  (K-Startup integrated announcements skipped: ${String(e?.message ?? e).slice(0, 60)})`); }
  return [...ann, ...biz].map(normalizeKStartup);
}

/** K-Startup program rows give links without a scheme ("www.k-startup.go.kr/..."). */
function withScheme(u) {
  const s = String(u ?? "").trim();
  if (!s) return null;
  return /^https?:\/\//i.test(s) ? s : `https://${s.replace(/^\/+/, "")}`;
}

/** @returns {CanonicalGrant} K-Startup announcement / integrated announcement mapping */
export function normalizeKStartup(it) {
  // getBusinessInformation02 rows describe a whole support program (no announcement number / dates).
  if (it.pbanc_sn == null && it.supt_biz_titl_nm) {
    // The id must stay ASCII: it becomes a file name through safeId(), where every Korean character turns into "_".
    const key = withScheme(it.detl_pg_url)?.match(/[?&]id=(\d+)/)?.[1]
      ?? createHash("sha256").update(it.supt_biz_titl_nm.trim()).digest("hex").slice(0, 12);
    return {
      id: `kstartup:biz:${it.biz_yr ?? ""}:${key}`,
      source: "kstartup",
      sourceUrl: withScheme(it.detl_pg_url),
      title: it.supt_biz_titl_nm,
      org: null,
      category: null, // biz_category_cd is a portal-internal code such as "cmrczn_Tab3"; kept in raw only
      region: null,
      target: stripHtml(it.biz_supt_trgt_info),
      kind: "program",
      deadline: null,
      postedAt: null,
      summary: stripHtml(it.supt_biz_intrd_info),
      attachments: [],
      raw: it,
    };
  }
  const id = it.pbanc_sn ?? it.id ?? it.biz_pbanc_nm ?? JSON.stringify(it).slice(0, 40);
  return {
    id: `kstartup:${id}`,
    source: "kstartup",
    sourceUrl: it.detl_pg_url ?? it.pbanc_dtl_url ?? null,
    title: it.biz_pbanc_nm ?? it.intg_pbanc_biz_nm ?? null,
    org: it.pbanc_ntrp_nm ?? it.sprv_inst ?? null,
    category: it.supt_biz_clsfc ?? null,
    region: it.supt_regin ?? null,
    target: it.aply_trgt_ctnt ?? it.biz_enyy ?? null,
    kind: "program",
    deadline: isoDate(it.pbanc_rcpt_end_dt) ?? null,
    postedAt: isoDate(it.pbanc_rcpt_bgng_dt) ?? null,
    summary: stripHtml(it.pbanc_ctnt),
    attachments: [], // K-Startup attachments live on the detail page only
    raw: it,
  };
}

// ----------------------------------------------
// Source: Subsidy24 / Gov24 public services (data.go.kr 15113968), odcloud REST.
//   Base: api.odcloud.kr/api/gov24/v3/serviceList. Covers all public services (welfare included),
//   so only business-related services are kept.
// ----------------------------------------------
const GOV24_BIZ = /소상공인|중소기업|창업|자영업|소공인|벤처|전통시장|상인|점포|판로|수출|경영개선|기업/;

async function fetchGov24(env, count) {
  const base = env.GOV24_ENDPOINT || "https://api.odcloud.kr/api/gov24/v3/serviceList";
  const rows = await fetchOdcloudPaged(base, env.DATA_GO_KR_SERVICE_KEY, { maxItems: count * 3, label: "Subsidy24" });
  return rows
    .map(normalizeGov24)
    .filter((g) => g && GOV24_BIZ.test(`${g.title ?? ""} ${g.summary ?? ""} ${g.target ?? ""} ${g.category ?? ""}`));
}

/** @returns {CanonicalGrant} Gov24 public-service mapping (Korean field keys) */
export function normalizeGov24(it) {
  const id = it["서비스ID"] ?? it.svcId ?? JSON.stringify(it).slice(0, 40);
  return {
    id: `gov24:${id}`,
    source: "gov24",
    sourceUrl: it["상세조회URL"] ?? it.servDtlLink ?? null,
    title: it["서비스명"] ?? null,
    org: it["소관기관명"] ?? it["소관부처명"] ?? null,
    category: it["서비스분야"] ?? null,
    region: it["소관기관명"] ?? null,
    target: it["지원대상"] ?? null,
    kind: "program",
    deadline: isoDate(it["신청기한"]) ?? null, // non-date text ("apply at the agency") -> null
    postedAt: null,
    summary: stripHtml(it["지원내용"] ?? it["서비스목적"] ?? it["서비스목적요약"] ?? null),
    attachments: [],
    raw: it,
  };
}

// ----------------------------------------------
// Source: SMEs24 announcement information (data.go.kr 15113191). LINK-type dataset: the real endpoint
//   is given in the provider's guide PDF, so the source only runs when MSS24_ENDPOINT is set.
//   The endpoint comes from configuration, therefore it is checked like any URL (https, public address).
//   It overlaps heavily with bizinfo, so cross-source dedup keeps only the net additions.
// ----------------------------------------------
async function fetchMss24(env, count) {
  await assertSafeUrl(env.MSS24_ENDPOINT, { allowedHosts: null });
  const url = new URL(env.MSS24_ENDPOINT);
  if (url.protocol !== "https:") throw new Error("MSS24_ENDPOINT must be an https URL");
  url.searchParams.set("serviceKey", env.DATA_GO_KR_SERVICE_KEY);
  url.searchParams.set("pageNo", "1");
  url.searchParams.set("numOfRows", String(count));
  const res = await fetch(url, { headers: UA, redirect: "error" });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { throw new Error("SMEs24: non-JSON response (check MSS24_ENDPOINT / key)"); }
  const items = json.items ?? json.data ?? json.response?.body?.items?.item ?? [];
  return (Array.isArray(items) ? items : [items]).map(normalizeMss24);
}

/** @returns {CanonicalGrant} SMEs24 mapping (to be adjusted against the provider guide) */
export function normalizeMss24(it) {
  const id = it.pblancId ?? it["공고번호"] ?? JSON.stringify(it).slice(0, 40);
  return {
    id: `mss24:${id}`,
    source: "mss24",
    sourceUrl: it.pblancUrl ?? it["상세URL"] ?? null,
    title: it.pblancNm ?? it["공고명"] ?? null,
    org: it.excInsttNm ?? it["기관명"] ?? null,
    category: it.lclasNm ?? null,
    region: it.jrsdInsttNm ?? null,
    target: it.trgetNm ?? null,
    kind: "program",
    deadline: isoDate(it.reqstEndDe ?? it["접수종료일"]) ?? null,
    postedAt: isoDate(it.registDt) ?? null,
    summary: stripHtml(it.bsnsSumryCn ?? it["사업개요"] ?? null),
    attachments: [],
    raw: it,
  };
}

// ----------------------------------------------
// Orchestration
// ----------------------------------------------
export function dedup(grants) {
  const seen = new Set();
  return grants.filter((g) => (seen.has(g.id) ? false : (seen.add(g.id), true)));
}

/** Cross-source dedup on normalised title + deadline. Only announcements with a deadline are compared
 *  (open-ended ones are kept). On a duplicate the one with attachments wins (bizinfo: the file source).
 *  Conservative: over-keeping is preferred over over-merging. */
export function dedupCrossSource(grants) {
  const norm = (s) => (s ?? "").replace(/\(.*?\)|\[.*?\]|\s+|[^\w가-힣]/g, "").toLowerCase().slice(0, 36);
  const best = new Map();
  const out = [];
  for (const g of grants) {
    const nt = norm(g.title);
    const k = g.deadline && nt.length >= 6 ? `${nt}|${g.deadline}` : null;
    if (!k) { out.push(g); continue; }
    const prev = best.get(k);
    if (!prev) { best.set(k, g); out.push(g); continue; }
    if ((g.attachments?.length ?? 0) > (prev.attachments?.length ?? 0)) {
      out[out.indexOf(prev)] = g;
      best.set(k, g);
    }
  }
  return out;
}

/** Which sources run, given keys and flags. Returns [slug, fn][] and a list of human-readable skip reasons. */
export function planSources(env, argv) {
  const wanted = selectedSources({ argv, env });
  const has = (name) => Boolean(env[name]);
  const count = Number(env.INGEST_COUNT ?? 50);
  const all = [
    ["bizinfo", has("BIZINFO_CRTFC_KEY"), "BIZINFO_CRTFC_KEY not set", () => fetchBizinfo(env, count)],
    ["bizinfo-event", has("BIZINFO_EVENT_KEY"), "BIZINFO_EVENT_KEY not set", () => fetchBizinfoEvent(env, count)],
    ["kstartup", has("DATA_GO_KR_SERVICE_KEY"), "DATA_GO_KR_SERVICE_KEY not set", () => fetchKStartup(env, count)],
    ["gov24", has("DATA_GO_KR_SERVICE_KEY"), "DATA_GO_KR_SERVICE_KEY not set", () => fetchGov24(env, count)],
    ["mss24", has("DATA_GO_KR_SERVICE_KEY") && has("MSS24_ENDPOINT"), "DATA_GO_KR_SERVICE_KEY or MSS24_ENDPOINT not set", () => fetchMss24(env, count)],
    ["ccei", true, "", () => fetchCCEI()],
    ["kocca", true, "", () => fetchKocca()],
    ["s2bridge", optInEnabled("s2bridge", { argv, env }), "opt-in source (set KRGI_ENABLE_S2BRIDGE=1)", () => fetchS2Bridge(500, { argv, env })],
    ["startuprecipe", optInEnabled("startuprecipe", { argv, env }), "opt-in source (set KRGI_ENABLE_STARTUPRECIPE=1)", () => fetchStartupRecipe({ argv, env })],
  ];
  const run = [];
  const skipped = [];
  for (const [slug, ready, reason, fn] of all) {
    if (wanted && !wanted.includes(slug)) continue;
    if (!wanted && SOURCES[slug].optIn && !ready) continue; // opt-in sources stay silent unless enabled
    if (ready) run.push([slug, fn]);
    else skipped.push(`${slug}: ${reason}`);
  }
  return { run, skipped };
}

async function main() {
  const argv = process.argv.slice(2);
  loadDotEnv();
  const paths = resolvePaths({ argv });
  const { run, skipped } = planSources(process.env, argv);
  for (const s of skipped) log(`- skipped ${s}`);

  const all = [];
  for (const [slug, fn] of run) {
    try {
      const got = await fn();
      all.push(...got);
      log(`ok  ${slug}: ${got.length}`);
    } catch (e) {
      log(`ERR ${slug}: ${String(e?.message ?? e)}${e?.cause ? ` (${e.cause.code ?? e.cause.message ?? e.cause})` : ""}`);
    }
  }

  const exact = dedup(all);
  const grants = dedupCrossSource(exact);
  const withDeadline = grants.filter((g) => g.deadline).length;
  const withAttach = grants.filter((g) => g.attachments?.length).length;
  const bySource = {};
  for (const g of grants) bySource[g.source] = (bySource[g.source] ?? 0) + 1;
  await mkdir(dirname(paths.grants), { recursive: true });
  await writeFile(paths.grants, JSON.stringify({ collectedAt: new Date().toISOString(), count: grants.length, grants }, null, 2));
  log(`\ntotal ${grants.length} (raw ${all.length} -> exact dedup ${exact.length} -> cross-source dedup ${grants.length})`);
  log(`  by source: ${Object.entries(bySource).map(([k, v]) => `${k} ${v}`).join(" | ")}`);
  log(`  with deadline ${withDeadline} | with attachments ${withAttach} -> ${paths.grants}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => {
    console.error("ingest failed:", e);
    process.exit(1);
  });
}
