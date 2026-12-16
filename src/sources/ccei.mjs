// Source: CCEI (Creative Economy Innovation Centers), integrated support-program board for 19 centers.
//   Site-internal JSON used by the board UI (not an official API) -> robots.txt is honoured.
//   AJAX: POST https://ccei.creativekorea.or.kr/service/business_list.json  body=pn=N (page, serialized #form1)
//   5 rows per page; result.size = total count -> page until size is reached.
//   Response: {result:{list:[...], size}, sPtime}. Observed fields (2026-06):
//     PROGRAM_TITLE/SUPPORT_NM (title), CD_NM2 (region, Korean), TYPE_NM (category), ELIGIBILITY (target),
//     C_SDATE/C_EDATE (application period), R_SDATE/R_EDATE (operation period), REG_DATE, content (HTML), SEQ/CODE (id).
import { RobotsBlockedError, politeFetch, sleep, isoDate, stripHtml } from "./_lib.mjs";

const LIST = "https://ccei.creativekorea.or.kr/service/business_list.json";
const VIEW = "https://ccei.creativekorea.or.kr/service/business_view.do";
const HEADERS = { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8", "X-Requested-With": "XMLHttpRequest" };

// `content` is double entity-encoded (&lt;h2&gt;...): decode first, then stripHtml.
const decode = (s) =>
  String(s || "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
    .replace(/&nbsp;/g, " ").replace(/&quot;/g, '"').replace(/&#39;/g, "'");

/** @returns {Promise<object[]>} CanonicalGrant[] */
export async function fetchCCEI(max = 400) {
  const out = [];
  for (let page = 1; out.length < max; page++) {
    let res;
    try { res = await politeFetch(LIST, { method: "POST", headers: HEADERS, body: `pn=${page}` }); } catch (e) { if (e instanceof RobotsBlockedError) throw e; break; }
    if (!res.ok) break;
    const j = await res.json().catch(() => null);
    const list = j?.result?.list ?? [];
    if (!Array.isArray(list) || list.length === 0) break;
    out.push(...list);
    const size = Number(j?.result?.size ?? 0);
    if (size && out.length >= size) break;
    await sleep(150);
  }
  return out.slice(0, max).map(normalize);
}

export function normalize(it) {
  const seq = it.SEQ ?? it.CODE ?? it.SUPPORT_CODE ?? null;
  return {
    id: `ccei:${seq ?? JSON.stringify(it).slice(0, 30)}`,
    source: "ccei",
    sourceUrl: seq ? `${VIEW}?seq=${seq}&menu_type=${it.MENU_TYPE ?? ""}` : "https://ccei.creativekorea.or.kr/service/business_list.do",
    title: it.PROGRAM_TITLE ?? it.SUPPORT_NM ?? null,
    org: it.CD_NM2 ? `${it.CD_NM2}창조경제혁신센터` : "창조경제혁신센터",
    category: it.TYPE_NM ?? it.MENU_TYPE_NM ?? null,
    region: it.CD_NM2 ?? null,
    target: it.ELIGIBILITY ?? null,
    kind: "program",
    deadline: isoDate(it.C_EDATE) ?? isoDate(it.R_EDATE) ?? null,
    postedAt: isoDate(it.REG_DATE) ?? isoDate(it.C_SDATE) ?? null,
    summary: stripHtml(decode(it.content)),
    attachments: [],
    // `content` (HTML) is huge: keep it out of raw so grants.json stays small. Only the essentials are kept.
    raw: { SEQ: seq, CD_NM2: it.CD_NM2, TYPE_NM: it.TYPE_NM, C_SDATE: it.C_SDATE, C_EDATE: it.C_EDATE },
  };
}
