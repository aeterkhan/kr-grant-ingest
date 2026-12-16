// Closed Korean industry taxonomy with synonym normalisation.
// Zero dependencies, pure functions. Used to ground LLM-extracted industry names and to report mapping coverage.

/** [code, label (Korean), synonym regex, domain-specific?]. Non-domain codes are general technologies / business types used across industries. */
const TABLE = [
  ["software", "소프트웨어", /소프트웨어|SaaS|클라우드\s*서비스/i, false],
  ["ai", "AI", /(?<![A-Za-z])AI(?![A-Za-z])|AX(?![A-Za-z])|인공지능|머신\s*러닝|딥\s*러닝/i, false],
  ["ict", "ICT", /(?<![A-Za-z])ICT(?![A-Za-z])|정보보호|보안|사이버|통신|디지털|(?<![A-Za-z])IoT(?![A-Za-z])/i, false],
  ["data", "데이터", /데이터|빅데이터/, false],
  ["manufacturing", "제조", /제조|생산\s*기업|가공업|뿌리\s*산업|소공인|공장/, false],
  ["distribution", "유통·도소매", /유통|도\s*[·ㆍ‧・]?\s*소매|도매|소매|물류|판매업|이커머스|전자상거래/, false],
  ["food", "식품·외식", /식품|식음료|외식|음식|푸드|주점|카페|제과|베이커리|식자재/, true],
  ["agri", "농림·수산·축산", /농업|농식품|농산|농촌|스마트팜|시설농업|수산|어업|양식|축산|임업|산림/, true],
  ["bio", "바이오·의약", /바이오|의약|제약|신약|생명\s*공학/, true],
  ["medical", "의료·헬스케어", /의료|헬스|치과|병원|디지털\s*치료/, true],
  ["mobility", "자동차·모빌리티", /자동차|모빌리티|자율\s*주행|이차\s*전지\s*차|(?<![A-Za-z])EV(?![A-Za-z])/, true],
  ["marine", "조선·해양", /조선(?!일보)|선박|해양|해운|항만/, true],
  ["aero", "항공·우주·방산", /항공|우주|드론|방위\s*산업|방산|위성/, true],
  ["robot", "로봇", /로봇|robot/i, true],
  ["semiconductor", "반도체·전자", /반도체|디스플레이|전자\s*부품|전장/, true],
  ["materials", "소재·부품·장비", /소재|부품|장비|금속|철강|화학|섬유\s*소재|금형|기계/, true],
  ["energy", "에너지", /에너지|전력|수소|태양광|풍력|이차\s*전지|배터리|원자력|원전/, true],
  ["environment", "환경·탄소", /환경|녹색|그린|탄소|온실가스|재활용|순환\s*경제/, true],
  ["construction", "건설·건축", /건설|건축|토목|인테리어|스마트\s*시티/, true],
  ["content", "콘텐츠·미디어", /콘텐츠|영화|영상|미디어|방송|게임|만화|웹툰|애니메이션|캐릭터|음악|출판|공연/, true],
  ["tourism", "관광·여행·숙박", /관광|여행|숙박|호텔|전시\s*컨벤션|국제\s*회의/, true],
  ["fashion", "패션·뷰티", /패션|의류|섬유|신발|액세서리|화장품|뷰티|미용|세탁/, true],
  ["finance", "금융·핀테크", /금융|핀테크|보험|자산\s*운용/, true],
  ["education", "교육", /교육(?!생)|에듀|이러닝/, true],
  ["service", "생활·사업 서비스", /서비스업|과학\s*(?:및\s*)?기술\s*서비스|지식\s*서비스|개인\s*서비스/, false],
  ["culture", "문화·예술·공예", /문화|예술|공예|디자인|전통/, true],
];

export const INDUSTRY_CODES = TABLE.map(([code, label]) => ({ code, label }));

/** Unify spelling variants (SW, S/W -> 소프트웨어; 인공지능 -> AI; IT, 정보통신 -> ICT; 제조기업 -> 제조업). */
export function normalizeIndustryTerm(value) {
  return String(value ?? "")
    .replace(/(?<![A-Za-z])S\s*\/\s*W(?![A-Za-z])/gi, "소프트웨어")
    .replace(/(?<![A-Za-z])SW(?![A-Za-z])/g, "소프트웨어")
    .replace(/소프트\s+웨어/g, "소프트웨어")
    .replace(/인공\s*지능(?:\s*\(\s*AI\s*\))?/g, "AI")
    .replace(/정보\s*통신(?:\s*기술)?(?:\s*\(\s*ICT\s*\))?/g, "ICT")
    .replace(/(?<![A-Za-z])IT(?![A-Za-z])/g, "ICT")
    .replace(/제조\s*(?:중소\s*)?(?:기업|업체|업|사)(?![가-힣]*원)/g, "제조업")
    .replace(/\s+/g, " ")
    .trim();
}

/** Standard industry codes found in a string (empty array when none). */
export function industryCodes(value) {
  const text = normalizeIndustryTerm(value);
  return TABLE.filter(([, , re]) => re.test(text)).map(([code]) => code);
}

/**
 * Does an industry name returned by a model refer to the same industry as the quoted source text,
 * even when the strings differ literally (제조업 vs 제조기업)? Only used as a relaxed first-pass match in quote verification.
 */
export function industryTermSupported(industry, quote) {
  const wanted = industryCodes(industry);
  if (!wanted.length) return false;
  const found = new Set(industryCodes(quote));
  return wanted.some((c) => found.has(c));
}

/** Mapping coverage of a list of distinct industry strings onto the standard codes. */
export function mappingReport(values) {
  const unique = [...new Set(values.map((v) => String(v ?? "").trim()).filter(Boolean))];
  const unmapped = unique.filter((v) => !industryCodes(v).length).sort();
  const byCode = {};
  for (const v of unique) for (const c of industryCodes(v)) byCode[c] = (byCode[c] ?? 0) + 1;
  return {
    unique: unique.length,
    mapped: unique.length - unmapped.length,
    mappedPct: unique.length ? Math.round(((unique.length - unmapped.length) / unique.length) * 1000) / 10 : 0,
    byCode,
    unmapped,
  };
}
