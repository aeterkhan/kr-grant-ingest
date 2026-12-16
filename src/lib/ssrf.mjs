// SSRF guard for downloads. Dependency-free (node:dns, node:net, node:http(s)).
//
//  - isBlockedIp(ip)        private / loopback / link-local / metadata / reserved addresses (IPv4 + IPv6)
//  - assertSafeUrl(url, o)  scheme http(s) only, no credentials, standard ports, host on the allowlist,
//                           DNS resolved and every resolved address must be public
//  - guardedFetch(url, o)   manual redirect handling (each hop re-validated, capped), response size capped,
//                           and the address is validated again at connect time (defeats DNS rebinding)
//
// The allowlist lives in config/allowed-hosts.json (see README). `allowedHosts: null` means "any public host".

import dns from "node:dns";
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { UA } from "./config.mjs";

export class SsrfError extends Error {
  constructor(message, code = "blocked") {
    super(message);
    this.code = code;
  }
}

// -- IP classification ------------------------------------------------------
const V4_BLOCKS = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
];
const v4ToInt = (ip) => ip.split(".").reduce((acc, part) => (acc << 8n) + BigInt(part), 0n);

function blockedV4(ip) {
  const value = v4ToInt(ip);
  return V4_BLOCKS.some(([base, bits]) => {
    const shift = BigInt(32 - bits);
    return value >> shift === v4ToInt(base) >> shift;
  });
}

/** Expand an IPv6 literal into 8 hextets (numbers). Returns null when it is not a valid IPv6 address. */
function expandV6(ip) {
  let text = ip.split("%")[0].toLowerCase();
  const tail = text.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (tail) {
    const n = v4ToInt(tail[1]);
    text = text.slice(0, -tail[1].length) + `${((n >> 16n) & 0xffffn).toString(16)}:${(n & 0xffffn).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const parts = [...head, ...Array(fill).fill("0"), ...rest].map((h) => parseInt(h, 16));
  return parts.length === 8 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff) ? parts : null;
}

/** True for any address that must never be fetched. Unparseable input counts as blocked. */
export function isBlockedIp(ip) {
  const kind = net.isIP(ip);
  if (kind === 4) return blockedV4(ip);
  if (kind !== 6) return true;
  const h = expandV6(ip);
  if (!h) return true;
  const allZero = h.slice(0, 7).every((n) => n === 0);
  if (allZero && (h[7] === 0 || h[7] === 1)) return true; // :: and ::1
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible: judge the embedded IPv4 address.
  if (h.slice(0, 5).every((n) => n === 0) && (h[5] === 0xffff || h[5] === 0)) {
    return blockedV4(`${h[6] >> 8}.${h[6] & 255}.${h[7] >> 8}.${h[7] & 255}`);
  }
  if ((h[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local (includes fd00:ec2::254 metadata)
  if ((h[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((h[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (h[0] === 0x64 && h[1] === 0xff9b) return true; // 64:ff9b::/96 NAT64
  if (h[0] === 0x2001 && h[1] === 0x0db8) return true; // documentation
  return false;
}

// -- Allowlist --------------------------------------------------------------
/**
 * Hosts allowed for attachment downloads. Opt-in source hosts are only added when the source is enabled.
 * @param {string} [file] path to allowed-hosts.json
 * @param {{ optIn?: string[] }} [opts] slugs of enabled opt-in sources
 */
export function loadAllowedHosts(file = new URL("../../config/allowed-hosts.json", import.meta.url), { optIn = [] } = {}) {
  const cfg = JSON.parse(readFileSync(file, "utf8"));
  const hosts = new Set((cfg.attachments ?? []).map((h) => h.toLowerCase()));
  for (const slug of optIn) for (const h of cfg.optIn?.[slug] ?? []) hosts.add(h.toLowerCase());
  return hosts;
}

const defaultLookup = (host) => dns.promises.lookup(host, { all: true });

/**
 * Validate a URL before any request. Returns the parsed URL.
 * @param {string} rawUrl
 * @param {{ allowedHosts?: Set<string> | null, lookup?: (host: string) => Promise<{address: string}[]> }} [opts]
 */
export async function assertSafeUrl(rawUrl, { allowedHosts = null, lookup = defaultLookup } = {}) {
  let url;
  try { url = new URL(rawUrl); } catch { throw new SsrfError("invalid URL", "invalid-url"); }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new SsrfError(`scheme not allowed: ${url.protocol}`);
  if (url.username || url.password) throw new SsrfError("credentials in URL");
  if (url.port && url.port !== "80" && url.port !== "443") throw new SsrfError(`port not allowed: ${url.port}`);
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (allowedHosts && !allowedHosts.has(host)) throw new SsrfError(`host not on allowlist: ${host}`);
  if (net.isIP(host)) {
    if (isBlockedIp(host)) throw new SsrfError(`address not allowed: ${host}`);
    return url;
  }
  let addresses;
  try { addresses = await lookup(host); } catch { throw new SsrfError(`DNS lookup failed: ${host}`, "dns"); }
  if (!addresses.length) throw new SsrfError(`no DNS records: ${host}`, "dns");
  for (const { address } of addresses) {
    if (isBlockedIp(address)) throw new SsrfError(`${host} resolves to a non-public address`);
  }
  return url;
}

// -- Transport ---------------------------------------------------------------
/** Connect-time lookup: refuses non-public addresses even if DNS changed after assertSafeUrl(). */
function safeLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    const bad = addresses.find((a) => isBlockedIp(a.address));
    if (bad) return callback(new SsrfError(`${hostname} resolves to a non-public address`));
    if (options?.all) return callback(null, addresses);
    return callback(null, addresses[0].address, addresses[0].family);
  });
}

/** Default transport: node:http(s) request with the safe lookup. Returns { status, headers, body (async iterable) }. */
export function nodeTransport(url, { headers, signal }) {
  return new Promise((resolve, reject) => {
    const lib = url.protocol === "https:" ? https : http;
    const req = lib.request(url, { method: "GET", headers, signal, lookup: safeLookup }, (res) => {
      resolve({ status: res.statusCode ?? 0, headers: res.headers, body: res });
    });
    req.on("error", reject);
    req.end();
  });
}

/**
 * Download with redirect and size caps. Every hop is re-validated (allowlist + DNS).
 * @returns {Promise<{ status: number, buffer: Buffer, finalUrl: string }>}
 */
export async function guardedFetch(rawUrl, {
  allowedHosts = null, maxRedirects = 3, maxBytes = 80 * 1024 * 1024, timeoutMs = 60_000,
  headers = UA, lookup = defaultLookup, transport = nodeTransport,
} = {}) {
  let current = rawUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const url = await assertSafeUrl(current, { allowedHosts, lookup });
    const res = await transport(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      res.body?.destroy?.();
      const location = res.headers.location;
      if (!location) throw new SsrfError("redirect without Location", "redirect");
      current = new URL(location, url).toString();
      continue;
    }
    const declared = Number(res.headers["content-length"] ?? 0);
    if (declared > maxBytes) { res.body?.destroy?.(); throw new SsrfError(`response too large: ${declared} bytes`, "too-large"); }
    const chunks = [];
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > maxBytes) { res.body?.destroy?.(); throw new SsrfError(`response exceeds ${maxBytes} bytes`, "too-large"); }
      chunks.push(Buffer.from(chunk));
    }
    return { status: res.status, buffer: Buffer.concat(chunks), finalUrl: url.toString() };
  }
  throw new SsrfError(`too many redirects (>${maxRedirects})`, "redirect");
}
