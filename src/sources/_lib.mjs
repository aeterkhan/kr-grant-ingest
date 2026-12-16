// Shared helpers for source adapters (zero LLM tokens, deterministic).
// One source = one file in src/sources/<slug>.mjs exporting `async function fetch<X>()` -> CanonicalGrant[].
// CanonicalGrant shape: see the JSDoc in ../ingest.mjs (id/source/sourceUrl/title/org/category/
// region/target/kind/deadline/postedAt/summary/attachments/raw).

import { UA, USER_AGENT, sleep } from "../lib/config.mjs";
import { RobotsBlockedError, robots } from "../lib/robots.mjs";

export { RobotsBlockedError, UA, USER_AGENT, sleep };

/** "20260716" | "2026.07.16" | "2026-07-16" | ISO "2026-07-16T09:.." -> "2026-07-16" (null when unparsable) */
export function isoDate(s) {
  if (!s) return null;
  const m = String(s).trim().replace(/\./g, "-").match(/(\d{4})-?(\d{2})-?(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

/** RFC822 RSS pubDate ("Mon, 29 Jun 2026 00:00:00 +0000") -> "2026-06-29" (null when unparsable) */
export function isoFromRfc(s) {
  if (!s) return null;
  const t = Date.parse(s);
  if (Number.isNaN(t)) return null;
  return new Date(t).toISOString().slice(0, 10);
}

/** Strip HTML tags and entities -> plain-text summary */
export function stripHtml(s) {
  if (!s || typeof s !== "string") return null;
  return s
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&#?\w+;/g, " ")
    .replace(/\s+/g, " ").trim() || null;
}

// -- Generic RSS (standard <item> parsing) --
export const rssBlocks = (xml) => [...String(xml).matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => m[1]);
export const rssTag = (block, t) => {
  const m = block.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)<\\/${t}>`));
  return m ? m[1].replace(/<!\[CDATA\[|\]\]>/g, "").trim() || null : null;
};
/** Deadline from description text of the form "~ 2026.07.12" */
export const rssDeadline = (desc) => {
  if (!desc) return null;
  const m = desc.match(/~\s*(\d{4})[.\-/]\s*(\d{1,2})[.\-/]\s*(\d{1,2})/);
  return m ? `${m[1]}-${String(m[2]).padStart(2, "0")}-${String(m[3]).padStart(2, "0")}` : null;
};

/**
 * fetch() for non-API site endpoints (HTML pages, site RSS feeds, site-internal JSON used by the web UI).
 * Honours robots.txt before the request; throws RobotsBlockedError when the path is disallowed.
 * Official API endpoints (bizinfo API, data.go.kr) do NOT go through this: they are exempt by policy.
 */
export async function politeFetch(url, init = {}, checker = robots) {
  if (!(await checker.allowed(String(url)))) throw new RobotsBlockedError(String(url));
  const delay = await checker.delayFor(String(url)); // Crawl-delay requested by the site (seconds, capped at 10)
  if (delay) await sleep(Math.min(delay, 10) * 1000);
  return fetch(url, { ...init, headers: { ...UA, ...(init.headers ?? {}) } });
}

/** Paginated JSON fetch from a site endpoint (page param + stop on empty); robots.txt honoured. */
export async function fetchJsonPaged(makeUrl, pick, { max = 500, gap = 150 } = {}) {
  const out = [];
  for (let page = 1; out.length < max; page++) {
    let res;
    try { res = await politeFetch(makeUrl(page)); } catch (e) { if (e instanceof RobotsBlockedError) throw e; break; }
    if (!res.ok) break;
    const json = await res.json().catch(() => null);
    if (!json) break;
    const items = pick(json);
    if (!Array.isArray(items) || items.length === 0) break;
    out.push(...items);
    await sleep(gap);
  }
  return out.slice(0, max);
}
