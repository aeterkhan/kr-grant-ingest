// Source: StartupRecipe announcements RSS (public feed of a private media site). OPT-IN, disabled by default.
//   The feed re-publishes curated third-party announcements. Check the site's terms of use and copyright
//   position before enabling it:  KRGI_ENABLE_STARTUPRECIPE=1  (or --enable-startuprecipe).
//   Feed: https://www.startuprecipe.co.kr/announcement/feed -> standard RSS <item>{title,link,pubDate,description}.
//   The application deadline is extracted from the description when present. robots.txt is honoured.
import { optInEnabled } from "../lib/config.mjs";
import { RobotsBlockedError } from "../lib/robots.mjs";
import { politeFetch, isoFromRfc, stripHtml, rssBlocks, rssTag, rssDeadline } from "./_lib.mjs";

const FEED = "https://www.startuprecipe.co.kr/announcement/feed";

/** @returns {Promise<object[]>} CanonicalGrant[] */
export async function fetchStartupRecipe(opts = {}) {
  if (!optInEnabled("startuprecipe", opts)) throw new Error("startuprecipe is disabled by default: set KRGI_ENABLE_STARTUPRECIPE=1 after reading the site's terms of use");
  let res;
  try { res = await politeFetch(FEED); } catch (e) { if (e instanceof RobotsBlockedError) throw e; return []; }
  if (!res.ok) return [];
  const xml = await res.text();
  return rssBlocks(xml).map(normalize);
}

export function normalize(block) {
  const link = rssTag(block, "link");
  const title = rssTag(block, "title");
  const desc = rssTag(block, "description");
  const pub = rssTag(block, "pubDate");
  const id = (link || title || "").split("/").pop() || (link || title || "").slice(0, 40);
  return {
    id: `startuprecipe:${id}`,
    source: "startuprecipe",
    sourceUrl: link,
    title,
    org: null,
    category: null,
    region: null,
    target: null,
    kind: "program",
    deadline: rssDeadline(desc),
    postedAt: isoFromRfc(pub),
    summary: stripHtml(desc),
    attachments: [],
    raw: { link, pubDate: pub },
  };
}
