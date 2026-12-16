// robots.txt parser and checker: offline, no network (fetch is injected).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { RobotsChecker, crawlDelay, isAllowed, parseRobots } from "../src/lib/robots.mjs";

const TXT = `
# comment
User-agent: *
Disallow: /private/
Disallow: /search
Allow: /private/public.html
Crawl-delay: 2

User-agent: kr-grant-ingest
Disallow: /only-us/
Allow: /

User-agent: BadBot
Disallow: /
`;

describe("parseRobots / isAllowed", () => {
  const parsed = parseRobots(TXT);

  it("uses our own group exclusively when one names our token", () => {
    assert.equal(isAllowed(parsed, "/only-us/x", "kr-grant-ingest"), false);
    assert.equal(isAllowed(parsed, "/private/secret", "kr-grant-ingest"), true, "the * group does not apply");
  });

  it("falls back to the * group for other agents; longest match wins, Allow wins ties", () => {
    assert.equal(isAllowed(parsed, "/private/x", "other"), false);
    assert.equal(isAllowed(parsed, "/private/public.html", "other"), true);
    assert.equal(isAllowed(parsed, "/search?q=1", "other"), false);
    assert.equal(isAllowed(parsed, "/about", "other"), true);
    assert.equal(isAllowed(parsed, "/anything", "badbot"), false);
  });

  it("supports * and $ wildcards and an empty Disallow", () => {
    const p = parseRobots("User-agent: *\nDisallow: /*.pdf$\nDisallow: /tmp*/cache\n\nUser-agent: open\nDisallow:\n");
    assert.equal(isAllowed(p, "/a/b.pdf", "x"), false);
    assert.equal(isAllowed(p, "/a/b.pdf?x=1", "x"), true, "$ anchors the end");
    assert.equal(isAllowed(p, "/tmp123/cache", "x"), false);
    assert.equal(isAllowed(p, "/anything", "open"), true);
  });

  it("groups several consecutive User-agent lines and reads Crawl-delay", () => {
    const p = parseRobots("User-agent: a\nUser-agent: kr-grant-ingest\nDisallow: /x\nCrawl-delay: 5\n");
    assert.equal(isAllowed(p, "/x/1", "kr-grant-ingest"), false);
    assert.equal(crawlDelay(p, "kr-grant-ingest"), 5);
    assert.equal(crawlDelay(parsed, "other"), 2);
    assert.equal(crawlDelay(parseRobots(""), "x"), null);
  });

  it("an empty or garbage file allows everything", () => {
    assert.equal(isAllowed(parseRobots(""), "/x"), true);
    assert.equal(isAllowed(parseRobots("garbage\n:::\n"), "/x"), true);
    assert.equal(isAllowed(parseRobots("﻿User-agent: *\nDisallow: /a"), "/a"), false, "BOM is ignored");
  });
});

describe("RobotsChecker", () => {
  const respond = (status, body = "") => async () => new Response(body, { status });

  it("fetches robots.txt once per host and caches the result", async () => {
    let calls = 0;
    const checker = new RobotsChecker({ fetchImpl: async (url) => { calls++; assert.equal(url, "https://example.test/robots.txt"); return new Response("User-agent: *\nDisallow: /no"); } });
    assert.equal(await checker.allowed("https://example.test/no/x"), false);
    assert.equal(await checker.allowed("https://example.test/yes"), true);
    assert.equal(await checker.allowed("https://example.test/yes?q=1"), true);
    assert.equal(calls, 1);
  });

  it("4xx = no robots.txt = allowed; 5xx and network errors = disallowed", async () => {
    assert.equal(await new RobotsChecker({ fetchImpl: respond(404) }).allowed("https://a.test/x"), true);
    assert.equal(await new RobotsChecker({ fetchImpl: respond(503) }).allowed("https://a.test/x"), false);
    assert.equal(await new RobotsChecker({ fetchImpl: async () => { throw new Error("down"); } }).allowed("https://a.test/x"), false);
  });

  it("sends our user agent and honours our own group", async () => {
    let seen;
    const checker = new RobotsChecker({ fetchImpl: async (_url, init) => { seen = init.headers["User-Agent"]; return new Response("User-agent: kr-grant-ingest\nDisallow: /blocked"); } });
    assert.equal(await checker.allowed("https://a.test/blocked/1"), false);
    assert.match(seen, /^kr-grant-ingest\/0\.1 \(\+https:\/\/github\.com\/aeterkhan\/kr-grant-ingest\)$/);
    assert.equal(await checker.delayFor("https://a.test/x"), null);
  });
});
