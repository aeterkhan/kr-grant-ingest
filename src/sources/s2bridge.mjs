// Source: S2Bridge (Shinhan Square Bridge) programs. OPT-IN, disabled by default.
//   The endpoint is the JSON API behind the site's own single-page app, not a published public API.
//   Check the site's terms of use before enabling it:  KRGI_ENABLE_S2BRIDGE=1  (or --enable-s2bridge).
//   API: https://api.s2bridge.com/api/v1/programs?page=N -> {data:{items:[...], pagination:{...}}}
//   Observed fields (2026-06): id/branch/businessType/programType/title/introduction/
//     recruitmentStartsAt/recruitmentEndsAt/qualification/selectionScale/benefit.
//   robots.txt is honoured for the request.
import { optInEnabled } from "../lib/config.mjs";
import { RobotsBlockedError } from "../lib/robots.mjs";
import { politeFetch, sleep, isoDate, stripHtml } from "./_lib.mjs";

const LIST = "https://api.s2bridge.com/api/v1/programs";
// The site home is used as sourceUrl (detail pages are SPA hash routes, so there is no stable deep link).
const SITE = "https://s2bridge.com/";

// branch code -> Korean region name
const BRANCH = {
  SEOUL: "서울", INCHEON: "인천", BUSAN: "부산", DAEGU: "대구", GWANGJU: "광주",
  DAEJEON: "대전", ULSAN: "울산", JEJU: "제주", GYEONGGI: "경기", GANGWON: "강원",
};
// programType -> kind (event-like vs support program)
const isEvent = (t) => /NETWORK|EVENT|SEMINAR|FORUM|CLUB|DEMO/i.test(String(t || ""));
// programType code -> Korean category label
const PTYPE_KO = {
  NETWORKING: "네트워킹", ETC: "기타", OPENINNOVATION: "오픈이노베이션", INCUBATION: "보육",
  GLOBAL: "글로벌", ACCELERATING: "액셀러레이팅", CONFERENCE: "컨퍼런스",
  IRDEMODAY: "IR데모데이", IRDEMODAYOBSERVE: "IR데모데이참관", COLLECTIVEIMPACT: "콜렉티브임팩트",
};
const ptypeKo = (t) => PTYPE_KO[String(t || "").toUpperCase()] ?? (t || null);

/** @returns {Promise<object[]>} CanonicalGrant[] */
export async function fetchS2Bridge(max = 500, opts = {}) {
  if (!optInEnabled("s2bridge", opts)) throw new Error("s2bridge is disabled by default: set KRGI_ENABLE_S2BRIDGE=1 after reading the site's terms of use");
  const out = [];
  for (let page = 1; out.length < max; page++) {
    let res;
    try { res = await politeFetch(`${LIST}?page=${page}`); } catch (e) { if (e instanceof RobotsBlockedError) throw e; break; }
    if (!res.ok) break;
    const json = await res.json().catch(() => null);
    const items = json?.data?.items ?? [];
    if (!Array.isArray(items) || items.length === 0) break;
    out.push(...items);
    const pg = json?.data?.pagination ?? {};
    const totalPages = pg.totalPages ?? pg.pages ?? pg.lastPage ?? null;
    if (totalPages && page >= totalPages) break;
    await sleep(150);
  }
  return out.slice(0, max).map(normalize);
}

export function normalize(it) {
  return {
    id: `s2bridge:${it.id}`,
    source: "s2bridge",
    sourceUrl: SITE,
    title: it.title ?? null,
    org: "신한 스퀘어브릿지",
    category: ptypeKo(it.programType),
    region: BRANCH[it.branch] ?? it.branch ?? null,
    target: it.businessType ?? it.qualification ?? null,
    kind: isEvent(it.programType) ? "event" : "program",
    deadline: isoDate(it.recruitmentEndsAt) ?? null,
    postedAt: isoDate(it.recruitmentStartsAt) ?? null,
    summary: stripHtml(it.introduction ?? it.benefit ?? null),
    attachments: [], // the API exposes no attachments; details live at sourceUrl
    raw: it,
  };
}
