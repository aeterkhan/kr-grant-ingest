// Source: KOCCA (Korea Creative Content Agency) support-program RSS feed (public). Content-sector programs.
//   Feed: https://www.kocca.kr/xml/rss/rss_pims.xml -> standard RSS <item>. robots.txt is honoured.
import { politeFetch, isoFromRfc, stripHtml, rssBlocks, rssTag, rssDeadline } from "./_lib.mjs";
import { RobotsBlockedError } from "../lib/robots.mjs";

const FEED = "https://www.kocca.kr/xml/rss/rss_pims.xml";

/** @returns {Promise<object[]>} CanonicalGrant[] */
export async function fetchKocca() {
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
  const id = (link || title || "").split(/[/?#]/).filter(Boolean).pop() || (link || title || "").slice(0, 40);
  return {
    id: `kocca:${id}`,
    source: "kocca",
    sourceUrl: link,
    title,
    org: "한국콘텐츠진흥원",
    category: "콘텐츠",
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
