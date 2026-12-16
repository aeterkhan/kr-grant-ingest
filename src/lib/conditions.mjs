// Deterministic parsing of the conditions an announcement itself states:
// region restriction, pre-startup (not yet registered) eligibility, "integrated notice" detection,
// situational preconditions, support form and the per-company amount unit.
//
// Regex only: no LLM, no network. Nothing here knows about any applicant: the functions read
// notice text and report what the notice says (with the matched quote), nothing more.
//
// The lookup tables live in ./condition-tables.json (region aliases, institution names,
// pre-startup phrases, precondition patterns) and are injected into createGates().
import { readFileSync } from "node:fs";

export const DEFAULT_TABLES = JSON.parse(readFileSync(new URL("./condition-tables.json", import.meta.url), "utf8"));

// -- Place names ---------------------------------------------------------
const SIDO_EXTRA = {
  서울: ["서울시"], 부산: ["부산시"], 대구: ["대구시"], 인천: ["인천시"], 광주: ["광주시"],
  대전: ["대전시"], 울산: ["울산시"], 세종: ["세종시"], 충북: [], 충남: [],
};
const GROUPS = {
  비수도권: ["부산", "대구", "광주", "대전", "울산", "세종", "강원", "충북", "충남", "전북", "전남", "경북", "경남", "제주"],
  수도권: ["서울", "인천", "경기"],
  호남권: ["광주", "전남", "전북"],
  전남광주통합특별시: ["전남", "광주"],
  전남광주: ["전남", "광주"],
};
// Cities / counties (plus Seoul districts). In running text only the form with a suffix (si/gun/gu) is accepted,
// so words such as "예산" (budget) or "상주 인력" (resident staff) do not produce false hits.
const CITIES = {
  경기: "수원시 성남시 의정부시 안양시 부천시 광명시 평택시 동두천시 안산시 고양시 과천시 구리시 남양주시 오산시 시흥시 군포시 의왕시 하남시 용인시 파주시 이천시 안성시 김포시 화성시 양주시 포천시 여주시 연천군 가평군 양평군",
  강원: "춘천시 원주시 강릉시 동해시 태백시 속초시 삼척시 홍천군 횡성군 영월군 평창군 정선군 철원군 화천군 양구군 인제군 양양군",
  충북: "청주시 충주시 제천시 보은군 옥천군 영동군 증평군 진천군 괴산군 음성군 단양군",
  충남: "천안시 공주시 보령시 아산시 서산시 논산시 계룡시 당진시 금산군 부여군 서천군 청양군 홍성군 예산군 태안군",
  전북: "전주시 군산시 익산시 정읍시 남원시 김제시 완주군 진안군 무주군 장수군 임실군 순창군 고창군 부안군",
  전남: "목포시 여수시 순천시 나주시 광양시 담양군 곡성군 구례군 고흥군 보성군 화순군 장흥군 강진군 해남군 영암군 무안군 함평군 영광군 장성군 완도군 진도군 신안군",
  경북: "포항시 경주시 김천시 안동시 구미시 영주시 영천시 상주시 문경시 경산시 의성군 청송군 영양군 영덕군 청도군 고령군 성주군 칠곡군 예천군 봉화군 울진군 울릉군",
  경남: "창원시 진주시 통영시 사천시 김해시 밀양시 거제시 양산시 의령군 함안군 창녕군 남해군 하동군 산청군 함양군 거창군 합천군",
  제주: "서귀포시",
  서울: "종로구 용산구 성동구 광진구 동대문구 중랑구 성북구 강북구 도봉구 노원구 은평구 서대문구 마포구 양천구 구로구 금천구 영등포구 동작구 관악구 서초구 강남구 송파구",
};

// -- Integrated notices (one notice that lists several sub-programs) ----------
const INTEGRATED_TITLE = /통합\s*(?:모집\s*)?(?:공고|안내)/;
const INTEGRATED_BODY = /(?:세부\s*)?사업\s*별(?:로)?\s*(?:신청\s*자격|지원\s*대상|자격\s*요건|지원\s*조건)[^.☞]{0,14}?(?:상이|다름|다르|다를)/;

const norm = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const uniq = (a) => [...new Set(a)];

// -- Support form: classify what kind of support a notice offers -------------
// The title is checked first, then the summary text (summary patterns only accept unambiguous wording).
const FORM_TITLE = [
  ["비용보전", /상생\s*보험|보험료|보증료|수수료|손해액\s*산정|비용\s*보전/],
  ["융자·보증", /융자|이차\s*보전|특례\s*보증|대출|팩토링|비즈플러스\s*카드|보증|(?:경영\s*안정|안정|육성|운전|시설|특별\s*경영|특별|경쟁력\s*강화\s*(?:사업)?)\s*자금/],
  ["바우처", /바우처|이용권/],
  ["비용보전", /물류비|포장재비|소송\s*비용|법률\s*비용|인증비|마케팅비|홍보비|운송비|참가비(?!\s*(?:무료|없|면제))|임차료|이자\s*(?:비용\s*)?지원|자문\s*비|(?:출원|인증)\s*(?:[·ㆍ‧]\s*인증\s*)?비|(?:박람회|전시회)\s*참가\s*비|입점\s*지원|분쟁\s*(?:국내\s*)?(?:대응\s*)?지원/],
  ["행사·교육", /컨설팅|심화\s*상담|상담\s*지원|멘토링|클리닉|교육생|아카데미|세미나|설명회|포럼|컨퍼런스|콘퍼런스|특강|웨비나|(?<![A-Za-z])IR(?![A-Za-z])|부스|법률\s*(?:상담|자문|지원)|자문\s*(?:프로그램|서비스)/],
  ["현물·공간", /입주|공간|장비|실증/],
];

// Subsidies that cover a fixed percentage of facility / site / rent costs: the stated cap is not cash received.
const COST_BASE = "(?:분양\\s*가(?:격|액)?|매입\\s*(?:가(?:격|액)?|비)|지가|설비\\s*투자\\s*(?:금\\s*액|액|비)|(?:장비|설비|기계)\\s*(?:구입|구매|도입)\\s*(?:비|액|가)|임대료|임차료|임차비|건축비|공사비|설치비|(?<!사업\\s{0,2})(?:비용|경비|실비))";
export const RATIO_SUBSIDY = new RegExp(`${COST_BASE}(?:\\s*\\([^)\\n]{0,40}\\))?\\s*의\\s*\\d{1,3}\\s*%`);
// Earmarked environment-improvement funds.
export const EARMARKED_FUND = /(?:근로\s*|작업\s*)?환경\s*개선\s*(?:금|비)(?![가-힣])/;
const SITE_SUBSIDY = /(?:입지|설비\s*(?:투자)?|장비|임대|임차)\s*보조금|(?:입지|설비\s*투자)\s*[,ㆍ·]\s*[^☞※.]{0,60}?보조금/;
// Services that provide consulting itself (for example lawyer advice): the amount is a service limit.
const CONSULT_SERVICE = /법률\s*상담\s*서비스|온라인\s*법률\s*(?:상담|자문)|자문(?:단)?\s*(?:소속\s*)?변호사|변호사(?:를|의)?\s*(?:통한\s*)?[^☞※.]{0,20}?(?:법률\s*)?(?:상담|자문)\s*(?:서비스|제공|지원)/;

// Summary text: only unambiguous wording is accepted.
const FORM_BODY = [
  ["융자·보증", /정책\s*자금\s*\)?\s*(?:융자|대출)|융자\s*\(\s*정책\s*자금|자금\s*대출\s*지원|융자\s*(?:금리|한도|조건|지원)|대출\s*(?:금리|한도)|(?:신용)?카드\s*(?:발급|한도)|자금\s*[\d,.]+\s*억\s*원?\s*이내[^☞]{0,40}(?:금리|이차\s*보전)/],
  ["비용보전", /보험료[^.☞]{0,16}지원|이자\s*(?:비용)?[^.☞]{0,24}지원|이자를\s*지원|수수료[^.☞]{0,30}지원|임차료[^.☞]{0,20}지원|(?:비용|참가비)\s*지원\s*[:：-]/],
  // Support that reimburses money already spent: the stated cap is not cash received.
  ["비용보전", new RegExp(
    "(?:물류비|포장재비|부자재비|인증비|시험비|검사비|마케팅비|홍보비|참가비|운송비|운송료|법률\\s*비용|임차료|보험료|보증료|수수료|체재비|항공료|숙박비)"
    + "(?!\\s*(?:는\\s*)?(?:무료|없|면제|납부|부담|상승|증가|인상))[^☞※]{0,60}?(?:지원|지급|보전|환급)"
    + "|(?:평가|분석|소송|물류|출원|제작|개발|구축|가입|획득)\\s*(?:에\\s*)?(?:(?:직접적으로\\s*)?소요(?:되는|된)\\s*)?(?:관련\\s*)?비용[^☞※]{0,50}?(?:지원|지급|보전|환급)",
  )],
  ["바우처", /바우처\s*(?:지급|발급)|바우처\s*(?:형태|방식)/],
  ["비용보전", RATIO_SUBSIDY],
  ["비용보전", SITE_SUBSIDY],
  ["비용보전", EARMARKED_FUND],
  ["행사·교육", CONSULT_SERVICE],
];


// Loan-product names ending in "론" (e.g. network loans). Common nouns are excluded and a finance context is required.
const LOAN_WORD = /[A-Za-z가-힣-]{2,}론(?![가-힣])/g;
const NOT_LOAN = /(?:토론|담론|총론|서론|결론|물론|이론|개론|여론|언론|법론|본론|각론|원론|반론|변론|공론|평론|추론|드론|클론|멜론|아이론)$/;
const LOAN_CONTEXT = /정책\s*자금|융자|대출|금리|상환/;
const hasLoanProduct = (title, summary) =>
  (String(title ?? "").match(LOAN_WORD) ?? []).some((w) => !NOT_LOAN.test(w)) &&
  LOAN_CONTEXT.test(`${title ?? ""} ${summary ?? ""}`);

export function createGates(TABLES = DEFAULT_TABLES) {
  const aliasToSidos = new Map();
  const addAlias = (alias, sidos) => aliasToSidos.set(alias, uniq([...(aliasToSidos.get(alias) ?? []), ...sidos]));
  for (const [sido, aliases] of Object.entries(TABLES.REGION_ALIASES)) {
    for (const a of [...aliases, ...(SIDO_EXTRA[sido] ?? [])]) addAlias(a, [sido]);
  }
  for (const [name, sidos] of Object.entries(GROUPS)) addAlias(name, sidos);
  const cityToSido = new Map();
  for (const [sido, list] of Object.entries(CITIES)) for (const c of list.split(" ")) cityToSido.set(c, sido);

  const byLength = (a, b) => b.length - a.length;
  const sidoAlt = [...aliasToSidos.keys()].sort(byLength).join("|");
  const cityAlt = [...cityToSido.keys()].sort(byLength).join("|");
  const PLACE = `(?<![가-힣])(?:${sidoAlt}|${cityAlt})`;
  const LIST = `${PLACE}(?:\\s*(?:[·ㆍ‧・,/]|및|또는)\\s*(?:${sidoAlt}|${cityAlt}))*`;
  const ENTITY = "(?:기업|업체|소상공인|사업장|사업자|법인|창업|스타트업|예비|중소|청년|주민|자(?![가-힣]))";
  const RESTRICTIONS = [
    // e.g. "SMEs located in Busan", "SMEs located in Gangneung-si", "pre-founders resident in Yongin"
    `(${LIST})\\s*(?:지역|권|관내|도내|시내)?\\s*(?:내\\s*)?(?:에\\s*)?(?:소재|거주|관내)(?:지를\\s*둔|한|하는|를\\s*둔|중인|인)?[^.☞※]{0,24}?${ENTITY}`,
    // e.g. "head office in Gumi-si", "head office or workplace in Daejeon"
    `(${LIST})\\s*(?:지역\\s*)?(?:내\\s*|관내\\s*|에\\s*)(?:본사|사업장|주사무소|본점|주소)`,
    // e.g. "SMEs in the Chungbuk region"
    `(${LIST})\\s*(?:지역|관내|도내)\\s*(?:내\\s*)?(?:의\\s*)?(?:중소|소상공인|영세|창업|기업|스타트업|사업장)`,
    // e.g. "workplace address is in Sangju-si and ..."
    `(?:사업장|본사|주민등록|거주지)\\s*(?:의\\s*)?(?:주소지?|소재지)?\\s*(?:가|는|이)?\\s*(?:모두\\s*)?(${LIST})(?=\\s*(?:이|인|일|에|지역|\\)|,))`,
    // e.g. "resident of or employed in Yongin-si"
    `(${LIST})\\s*(?:에\\s*)?(?:거주|재직|재학)`,
  ].map((src) => new RegExp(src, "g"));

  /** Place names in a string -> list of provinces/metros (sidos) and of cities/counties/districts. */
  function placesIn(text, { bareCities = false } = {}) {
    const sidos = [];
    const cities = [];
    let rest = String(text ?? "");
    for (const city of [...cityToSido.keys()].sort(byLength)) {
      const forms = bareCities && city.length > 2 ? [city, city.slice(0, -1)] : [city];
      if (forms.some((f) => rest.includes(f))) {
        cities.push({ city, sido: cityToSido.get(city) });
        for (const f of forms) rest = rest.split(f).join(" ");
      }
    }
    for (const alias of [...aliasToSidos.keys()].sort(byLength)) {
      if (!rest.includes(alias)) continue;
      sidos.push(...aliasToSidos.get(alias));
      rest = rest.split(alias).join(" ");
    }
    return { sidos: uniq([...sidos, ...cities.map((c) => c.sido)]), plainSidos: uniq(sidos), cities };
  }

  const sidoKey = (r) => (r ? placesIn(r).sidos[0] ?? null : null);

  /** Collect place names from restriction phrases such as "applicants located in X" (preferential / excluded wording is ignored). */
  function restrictionPlaces(text) {
    const sidos = [];
    const plainSidos = [];
    const cities = [];
    for (const re of RESTRICTIONS) {
      for (const m of text.matchAll(re)) {
        const tail = text.slice(m.index + m[0].length, m.index + m[0].length + 14);
        if (/우대|가점|제외|불가|투자사/.test(tail)) continue;
        const found = placesIn(m[1]);
        sidos.push(...found.sidos);
        plainSidos.push(...found.plainSidos);
        cities.push(...found.cities);
      }
    }
    return { sidos: uniq(sidos), plainSidos: uniq(plainSidos), cities };
  }

  const isIntegratedNotice = (title, summary) =>
    INTEGRATED_TITLE.test(title ?? "") || INTEGRATED_BODY.test(norm(summary));

  /** True when the text states that unregistered (pre-startup) applicants are eligible and that is not denied right after. */
  function allowsPreStartup(text) {
    const re = new RegExp(TABLES.PRE_STARTUP, "g");
    const denied = new RegExp(TABLES.PRE_STARTUP_DENIED);
    let m;
    while ((m = re.exec(text))) {
      const end = m.index + m[0].length;
      if (!denied.test(text.slice(end, end + 30))) return true;
    }
    return false;
  }

  /** Situational preconditions found in line-flattened text. Exclusion / preference / "may apply" contexts are skipped. */
  const PRECONDITIONS = TABLES.PRECONDITION_META.map(([kind, re]) => [kind, new RegExp(re, "g")]);
  function matchPreconditions(text) {
    const flat = norm(text);
    const found = [];
    for (const [kind, re] of PRECONDITIONS) {
      if (found.some(([k]) => k === kind)) continue;
      for (const m of flat.matchAll(re)) {
        const before = flat.slice(Math.max(0, m.index - 24), m.index).split(/[.☞※]/).pop() ?? "";
        const after = flat.slice(m.index + m[0].length, m.index + m[0].length + 16).split(/[.☞※]/)[0];
        if (/제외|불가/.test(before) || /우대|가점|제외|불가|지원\s*가능|가능합니다/.test(after)) continue;
        // "companies with export records or planning to export": an open alternative means this is not a precondition.
        if (kind === "수출·해외 전제" && /^\s*(?:또는|혹은)[^.☞※]{0,12}(?:예정|희망)/.test(flat.slice(m.index + m[0].length))) continue;
        if (kind === "컨소시엄 구성" && /단독\s*(?:또는|혹은|[·ㆍ/])/.test(flat)) continue;
        found.push([kind, m[0].trim().slice(0, 90)]);
        break;
      }
    }
    return found;
  }

  const INSTITUTIONS = new RegExp(TABLES.INSTITUTION_NAMES, "g");
  function extendedSupportForm({ title, summary }) {
    const heading = String(title ?? "").replace(INSTITUTIONS, " ");
    const byTitle = FORM_TITLE.find(([, re]) => re.test(heading))?.[0];
    if (hasLoanProduct(heading, summary)) return "융자·보증";
    if (byTitle) return byTitle;
    const body = norm(summary).replace(INSTITUTIONS, " ");
    return FORM_BODY.find(([, re]) => re.test(body))?.[0];
  }

  return { placesIn, restrictionPlaces, sidoKey, isIntegratedNotice, allowsPreStartup, matchPreconditions, extendedSupportForm };
}

const AMOUNT_TOKEN = /(\d+(?:\.\d+)?)\s*(억|천만|백만|천원|만\s*원|만)/g;
const UNIT_VALUE = { 억: 10000, 천만: 1000, 백만: 100, 천원: 0.1 };

/**
 * Does the notice say the amount (in units of 10,000 KRW) is given per company or per consortium?
 * Returns "per-company" | "per-consortium" | null (not stated). Totals ("총 사업비 ...") are skipped.
 */
export function amountUnitOf(text, amountMan) {
  if (!text || amountMan == null) return null;
  const t = String(text).replace(/,/g, "");
  let perCompany = false;
  for (const m of t.matchAll(AMOUNT_TOKEN)) {
    const unit = m[2].replace(/\s/g, "").replace("만원", "만");
    if (Math.round(parseFloat(m[1]) * (UNIT_VALUE[unit] ?? 1)) !== amountMan) continue;
    const before = t.slice(Math.max(0, m.index - 36), m.index).split(/[☞※\n]/).pop() ?? "";
    const after = t.slice(m.index + m[0].length, m.index + m[0].length + 14);
    if (/컨소시엄\s*(?:당|별)/.test(before)) return "per-consortium";
    if (/총\s*(?:사업비|지원\s*(?:규모|금|액)?|예산|규모)?\s*[:：]?\s*(?:약\s*)?$|사업\s*규모[^\n]{0,8}$/.test(before)) continue;
    if (
      /(?:기업|업체|과제|개\s*사|社|팀|점포|소상공인|사업자|창업자|곳)\s*(?:당|별)[^☞\n]{0,26}$/.test(before) ||
      /^\s*(?:원)?\s*(?:내외|이내|한도)?\s*\/\s*(?:社|사(?![가-힣])|팀|기업|개사|업체)/.test(after)
    ) {
      perCompany = true;
    }
  }
  return perCompany ? "per-company" : null;
}

// -- Business age and applicant types as stated in the notice ---------------
const AGE_TOKEN = /(?:창업|업력|설립|개업|사업\s*개시)[^.☞\n]{0,14}?(\d{1,2})\s*년\s*(이내|미만|이하|이상|차)/;

/**
 * Business-age requirement such as "founded within 7 years" / "업력 3년 이내".
 * Returns { years, relation, quote } or null. relation: "within" (이내/이하/미만/차) | "at-least" (이상).
 * "미만" (under N) is reported as "within" with the exclusive bound noted in `exclusive`.
 */
export function parseBusinessAge(text) {
  const m = String(text ?? "").match(AGE_TOKEN);
  if (!m) return null;
  return {
    years: Number(m[1]),
    relation: m[2] === "이상" ? "at-least" : "within",
    ...(m[2] === "미만" ? { exclusive: true } : {}),
    quote: m[0].replace(/\s+/g, " ").trim().slice(0, 60),
  };
}

const APPLICANT_TYPE_RULES = [
  ["pre-founder", /예비\s*창업|창업\s*(?:을\s*)?(?:준비|희망|예정)/],
  ["sole-proprietor", /개인\s*사업자/],
  ["corporation", /법인(?!\s*등기)/],
  ["sme", /중소\s*(?:기업|벤처)|중소\s*[ㆍ·‧・,/]\s*(?:벤처|중견)/],
  ["small-business-owner", /소상공인|소공인|자영업/],
  ["startup", /(?<!예비\s*)창업\s*(?:기업|자)|스타트업|벤처\s*기업/],
  ["institution", /대학|연구\s*(?:기관|소)|협회|지자체|공공\s*기관/],
];

/**
 * Applicant types mentioned in the eligibility clause ("지원대상" blocks) of a notice.
 * Pass the already-isolated target text (not the whole notice) to avoid picking up unrelated mentions.
 * Returns an array of codes such as "pre-founder", "sme", "small-business-owner".
 */
export function parseApplicantTypes(targetText) {
  const text = String(targetText ?? "");
  return APPLICANT_TYPE_RULES.filter(([, re]) => re.test(text)).map(([code]) => code);
}
