// Minimal, dependency-free robots.txt support (RFC 9309 semantics, the subset we need).
//
//  - parseRobots(text)            -> parsed groups
//  - isAllowed(parsed, path, ua)  -> boolean (honours Disallow for our user-agent token and for `*`)
//  - crawlDelay(parsed, ua)       -> seconds | null
//  - RobotsChecker                -> fetches /robots.txt once per host, caches it, answers allowed(url)
//
// Group selection: if any group names our product token (case-insensitive) only those groups apply,
// otherwise the `*` groups apply. Inside the chosen groups the longest matching rule wins; on a tie
// Allow beats Disallow. `*` and `$` wildcards are supported. An empty `Disallow:` allows everything.
//
// Fetch failures: 4xx (no robots.txt) -> everything allowed. 5xx or network error -> everything
// disallowed for that host during this run (RFC 9309 section 2.3.1.4).
//
// API endpoints are exempt by policy: callers only use this for HTML crawling and file downloads.

import { PRODUCT, USER_AGENT } from "./config.mjs";

const MAX_ROBOTS_BYTES = 500 * 1024;

export function parseRobots(text) {
  const groups = [];
  let current = null;
  let lastWasAgent = false;
  for (const raw of String(text ?? "").replace(/^﻿/, "").split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const idx = line.indexOf(":");
    if (idx < 0) continue;
    const field = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (field === "user-agent") {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [], crawlDelay: null };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!current) continue;
    if (field === "allow" || field === "disallow") {
      // An empty Disallow means "allow all"; an empty Allow is a no-op. Neither adds a rule.
      if (value) current.rules.push({ allow: field === "allow", path: value });
    } else if (field === "crawl-delay") {
      const n = Number(value);
      if (Number.isFinite(n) && n >= 0) current.crawlDelay = n;
    }
  }
  return { groups };
}

function groupsFor(parsed, ua) {
  const token = ua.toLowerCase();
  const named = parsed.groups.filter((g) => g.agents.includes(token));
  return named.length ? named : parsed.groups.filter((g) => g.agents.includes("*"));
}

/** robots.txt path pattern -> RegExp (supports `*` and trailing `$`). */
function patternToRegExp(pattern) {
  const anchored = pattern.endsWith("$");
  const body = (anchored ? pattern.slice(0, -1) : pattern).replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${body}${anchored ? "$" : ""}`);
}

export function isAllowed(parsed, path, ua = PRODUCT) {
  const target = path || "/";
  let best = null;
  for (const group of groupsFor(parsed, ua)) {
    for (const rule of group.rules) {
      if (!patternToRegExp(rule.path).test(target)) continue;
      const len = rule.path.replace(/\*/g, "").length;
      if (!best || len > best.len || (len === best.len && rule.allow && !best.allow)) best = { len, allow: rule.allow };
    }
  }
  return best ? best.allow : true;
}

export function crawlDelay(parsed, ua = PRODUCT) {
  const delays = groupsFor(parsed, ua).map((g) => g.crawlDelay).filter((d) => d != null);
  return delays.length ? Math.max(...delays) : null;
}

const ALLOW_ALL = { groups: [] };
const DISALLOW_ALL = { groups: [{ agents: ["*"], rules: [{ allow: false, path: "/" }], crawlDelay: null }] };

export class RobotsChecker {
  /** @param {{ fetchImpl?: typeof fetch, ua?: string, token?: string, timeoutMs?: number }} [opts] */
  constructor({ fetchImpl = fetch, ua = USER_AGENT, token = PRODUCT, timeoutMs = 10_000 } = {}) {
    this.fetchImpl = fetchImpl;
    this.ua = ua;
    this.token = token;
    this.timeoutMs = timeoutMs;
    this.cache = new Map();
  }

  async rulesFor(url) {
    const { protocol, host } = new URL(url);
    const key = `${protocol}//${host}`;
    if (!this.cache.has(key)) this.cache.set(key, this.#load(key));
    return this.cache.get(key);
  }

  async #load(origin) {
    try {
      const res = await this.fetchImpl(`${origin}/robots.txt`, {
        headers: { "User-Agent": this.ua },
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: "follow",
      });
      if (res.status >= 500) return DISALLOW_ALL;
      if (!res.ok) return ALLOW_ALL;
      const text = await res.text();
      return parseRobots(text.slice(0, MAX_ROBOTS_BYTES));
    } catch {
      return DISALLOW_ALL;
    }
  }

  /** May our crawler fetch this URL? */
  async allowed(url) {
    const u = new URL(url);
    return isAllowed(await this.rulesFor(url), `${u.pathname}${u.search}`, this.token);
  }

  /** Seconds the site asks us to wait between requests (null when unspecified). */
  async delayFor(url) {
    return crawlDelay(await this.rulesFor(url), this.token);
  }
}

/** Shared checker for one process. */
export const robots = new RobotsChecker();

export class RobotsBlockedError extends Error {
  constructor(url) {
    super(`blocked by robots.txt: ${url}`);
    this.code = "blocked-robots";
  }
}

/** Throw RobotsBlockedError unless robots.txt allows the URL. */
export async function assertRobotsAllowed(url, checker = robots) {
  if (!(await checker.allowed(url))) throw new RobotsBlockedError(url);
}
