// SSRF guard: offline. DNS and the transport are injected, no socket is opened.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Readable } from "node:stream";
import { SsrfError, assertSafeUrl, guardedFetch, isBlockedIp, loadAllowedHosts } from "../src/lib/ssrf.mjs";

const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];

describe("isBlockedIp", () => {
  it("blocks private, loopback, link-local, metadata and reserved IPv4", () => {
    for (const ip of ["0.0.0.0", "10.1.2.3", "100.64.0.1", "127.0.0.1", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.1.1", "198.18.0.1", "224.0.0.1", "255.255.255.255"]) {
      assert.equal(isBlockedIp(ip), true, ip);
    }
  });
  it("allows ordinary public IPv4", () => {
    for (const ip of ["8.8.8.8", "93.184.216.34", "172.32.0.1", "11.0.0.1"]) assert.equal(isBlockedIp(ip), false, ip);
  });
  it("blocks IPv6 loopback, unique-local, link-local, multicast, mapped private IPv4", () => {
    for (const ip of ["::1", "::", "fc00::1", "fd00:ec2::254", "fe80::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:a9fe:a9fe", "64:ff9b::1"]) {
      assert.equal(isBlockedIp(ip), true, ip);
    }
    assert.equal(isBlockedIp("2606:4700:4700::1111"), false);
    assert.equal(isBlockedIp("::ffff:8.8.8.8"), false);
  });
  it("treats junk as blocked", () => {
    assert.equal(isBlockedIp("not-an-ip"), true);
    assert.equal(isBlockedIp(""), true);
  });
});

describe("assertSafeUrl", () => {
  const allowed = new Set(["www.bizinfo.go.kr"]);
  const ok = (url, o = {}) => assertSafeUrl(url, { allowedHosts: allowed, lookup: publicDns, ...o });

  it("accepts an allowlisted https host with public DNS", async () => {
    assert.equal((await ok("https://www.bizinfo.go.kr/cmm/fms/getImageFile.do?atchFileId=F1")).hostname, "www.bizinfo.go.kr");
    await ok("http://www.bizinfo.go.kr/x");
  });
  it("rejects other schemes, credentials, odd ports and hosts off the allowlist", async () => {
    for (const url of ["file:///etc/passwd", "ftp://www.bizinfo.go.kr/x", "gopher://x", "https://user:pw@www.bizinfo.go.kr/", "https://www.bizinfo.go.kr:8443/", "https://evil.example.com/", "https://www.bizinfo.go.kr.evil.com/", "not a url"]) {
      await assert.rejects(() => ok(url), SsrfError, url);
    }
  });
  it("rejects a host that resolves to a private / metadata / loopback address (any record)", async () => {
    for (const address of ["127.0.0.1", "169.254.169.254", "10.0.0.5", "::1"]) {
      await assert.rejects(() => ok("https://www.bizinfo.go.kr/", { lookup: async () => [{ address: "93.184.216.34" }, { address }] }), /non-public/, address);
    }
  });
  it("rejects IP literals that are private, even when no allowlist is set", async () => {
    await assert.rejects(() => assertSafeUrl("http://169.254.169.254/latest/meta-data", { lookup: publicDns }), SsrfError);
    await assert.rejects(() => assertSafeUrl("http://[::1]/", { lookup: publicDns }), SsrfError);
    await assert.rejects(() => assertSafeUrl("http://2130706433/", { lookup: async () => [{ address: "127.0.0.1" }] }), SsrfError, "decimal IPv4 is normalised by URL then resolved/blocked");
  });
  it("allowedHosts: null accepts any public host (used for configured API endpoints)", async () => {
    await assertSafeUrl("https://apis.example.test/x", { allowedHosts: null, lookup: publicDns });
    await assert.rejects(() => assertSafeUrl("https://apis.example.test/x", { allowedHosts: null, lookup: async () => [{ address: "192.168.0.9" }] }), SsrfError);
  });
  it("DNS failure is reported as a dns error", async () => {
    await assert.rejects(() => ok("https://www.bizinfo.go.kr/", { lookup: async () => { throw new Error("ENOTFOUND"); } }), (e) => e.code === "dns");
  });
});

describe("guardedFetch", () => {
  const hosts = new Set(["a.test", "b.test"]);
  const body = (text) => Readable.from([Buffer.from(text)]);
  const opts = (transport, extra = {}) => ({ allowedHosts: hosts, lookup: publicDns, transport, ...extra });

  it("returns the body and final URL", async () => {
    const got = await guardedFetch("https://a.test/f", opts(async () => ({ status: 200, headers: {}, body: body("hello") })));
    assert.equal(got.buffer.toString(), "hello");
    assert.equal(got.finalUrl, "https://a.test/f");
  });
  it("follows redirects only to allowlisted hosts and re-validates every hop", async () => {
    const seen = [];
    const transport = async (url) => {
      seen.push(url.hostname);
      return url.hostname === "a.test" ? { status: 302, headers: { location: "https://b.test/next" }, body: body("") } : { status: 200, headers: {}, body: body("ok") };
    };
    assert.equal((await guardedFetch("https://a.test/", opts(transport))).buffer.toString(), "ok");
    assert.deepEqual(seen, ["a.test", "b.test"]);
    const evil = async () => ({ status: 302, headers: { location: "https://evil.example.com/x" }, body: body("") });
    await assert.rejects(() => guardedFetch("https://a.test/", opts(evil)), /allowlist/);
    const toMeta = async () => ({ status: 302, headers: { location: "http://169.254.169.254/" }, body: body("") });
    await assert.rejects(() => guardedFetch("https://a.test/", opts(toMeta)), SsrfError);
  });
  it("caps the number of redirects", async () => {
    const loop = async () => ({ status: 302, headers: { location: "https://a.test/again" }, body: body("") });
    await assert.rejects(() => guardedFetch("https://a.test/", opts(loop, { maxRedirects: 2 })), /too many redirects/);
    await assert.rejects(() => guardedFetch("https://a.test/", opts(loop, { maxRedirects: 0 })), SsrfError);
  });
  it("caps the response size, both declared and streamed", async () => {
    await assert.rejects(() => guardedFetch("https://a.test/", opts(async () => ({ status: 200, headers: { "content-length": "1000" }, body: body("x") }), { maxBytes: 10 })), /too large/);
    await assert.rejects(() => guardedFetch("https://a.test/", opts(async () => ({ status: 200, headers: {}, body: body("x".repeat(50)) }), { maxBytes: 10 })), /exceeds/);
  });
});

describe("config/allowed-hosts.json", () => {
  it("keeps opt-in hosts out unless the source is enabled", () => {
    const base = loadAllowedHosts();
    assert.ok(base.has("www.bizinfo.go.kr"));
    assert.ok(!base.has("startuprecipe.co.kr") && !base.has("s2bridge.com"));
    assert.ok(loadAllowedHosts(undefined, { optIn: ["startuprecipe"] }).has("startuprecipe.co.kr"));
  });
});
