#!/usr/bin/env node
// Deterministic field extractor (zero LLM tokens): attachment text (body + tables) -> structured fields.
//
//   node src/extract-fields.mjs <grantId> <file.hwp> [--data-dir=./data]
//   e.g. node src/extract-fields.mjs bizinfo:PBLN_000000000123532 ./some-notice.hwp
//
// Output: <data-dir>/verified/<safeId>.json. Rule based (regex / tables). Fields that cannot be resolved
// are omitted or null; nothing is guessed. The optional LLM step (extract-llm.mjs) is separate and off by default.

import { writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { extractHwp, tableToMarkdown } from "./extract-hwp.mjs";
import { resolvePaths } from "./lib/config.mjs";
import { amountUnitOf, createGates, parseApplicantTypes, parseBusinessAge, RATIO_SUBSIDY, EARMARKED_FUND } from "./lib/conditions.mjs";
import { safeId } from "./verified-store.mjs";

const GATES = createGates();

export const allowsPreStartup = (text) => GATES.allowsPreStartup(text);

// Join an eligibility heading line with its continuation lines into one sentence (handles wrapped lines).
const TARGET_HEAD = /(?:지원|신청|모집|참여)\s*(?:대상|자격)\s*(?:[:：]|$)|☞/;
const NEW_ITEM = /^\s*(?:\d{1,2}\s*[.)]|[가-하]\s*[.)]|[□■○●◦❍▢▪◈◆ㅇ*※☞|#<【\[①-⑳-])/;

function targetBlocks(text, limit = 3) {
  const lines = text.split("\n");
  const blocks = [];
  for (let i = 0; i < lines.length && blocks.length < limit; i++) {
    if (!TARGET_HEAD.test(lines[i])) continue;
    const parts = [lines[i]];
    for (let j = i + 1; j < lines.length && parts.length < 4; j++) {
      if (!lines[j].trim() || NEW_ITEM.test(lines[j])) break;
      parts.push(lines[j]);
    }
    const block = parts.join(" ").replace(/\s+/g, " ").trim();
    if (!/(?:제외|제한|우대|가점)\s*(?:대상|자격|사항)/.test(block)) blocks.push(block);
  }
  return blocks;
}

/** Support amount in units of 10,000 KRW, context aware. Only amount contexts (support money / scale / maximum / limit)
 *  are accepted; non-amount figures (revenue, evaluation value, total project cost, burden) are ignored. null when unsure. */
function parseAmountMan(text) {
  if (!text) return null;
  const t = text.replace(/,/g, "");
  const mult = (u) => (u === "억" ? 10000 : u === "천만" ? 1000 : u === "백만" ? 100 : u === "천원" ? 0.1 : 1);
  const val = (n, u) => { const v = Math.round(parseFloat(n) * mult(u)); return v >= 50 ? v : null; };
  // Priority 1: per-applicant headline "(company|project|institution) per ... up to N" - avoids confusion with follow-up amounts in tables
  let m = t.match(/(?:기업|업체|과제|개사|사|기관)\s*(?:당|별)[^\n]{0,18}?최대\s*(\d+(?:\.\d+)?)\s*(억|천만|백만|천원|만)/);
  if (m) { const v = val(m[1], m[2]); if (v) return v; }
  // Priority 2: "support scale ... N unit" (counts of companies are skipped automatically because the unit does not match)
  m = t.match(/지원\s*규모[^\n]{0,24}?(\d+(?:\.\d+)?)\s*(억|천만|백만|천원|만)/);
  if (m) { const v = val(m[1], m[2]); if (v) return v; }
  // Priority 3: context-aware maximum (revenue, valuation, market size, total cost, burden excluded; amount contexts only)
  const AMT = /(지원금|지원\s*한도|지원\s*내용|지원\s*금액|보조금|지급|최대|한도|이내)/;
  const NONAMT = /(매출|연매출|평가액|시가|기업가치|자본금|투자유치|출원|등록|상장|시장\s*규모|총\s*사업비|부담금|이상\s*\S*\s*기업)/;
  const re = /(\d+(?:\.\d+)?)\s*(억|천만|백만|천원|만\s*원|만)/g;
  const strong = [];
  while ((m = re.exec(t))) {
    const v = val(m[1], m[2].replace(/\s/g, "").replace("만원", "만"));
    if (!v) continue;
    const near = t.slice(Math.max(0, m.index - 8), m.index);
    const before = t.slice(Math.max(0, m.index - 20), m.index);
    if (NONAMT.test(near)) continue;
    if (AMT.test(before)) strong.push(v);
  }
  return strong.length ? Math.max(...strong) : null;
}

/** Self-funding ratio 0..1: "10% or more self-funded" / "self-funding 10%" / "private contribution ... 10% or more". */
// A self-funding clause attached to "additional support" is not the base program's ratio.
const ADDON_CONDITION = /(?:^|[·ㆍ\-*※▪□○●❍])\s*추가\s*지원\s*(?:[:：]|조건|요건)|(?:경우|시)(?:에)?\s*한(?:하여|해|함)?[^\n]{0,40}추가(?:로)?\s*지원/;
const SELF_RATIO_PATTERNS = [
  /(?:자부담|부담금|민간\s*부담)[^%\d]{0,14}(\d{1,2})\s*%/g,
  /(\d{1,2})\s*%\s*(?:이상\s*)?(?:자부담|부담)/g,
];
function parseSelfRatio(text) {
  const lineAt = (i) => {
    const end = text.indexOf("\n", i);
    return text.slice(text.lastIndexOf("\n", i) + 1, end < 0 ? text.length : end);
  };
  for (const re of SELF_RATIO_PATTERNS) {
    for (const m of text.matchAll(re)) {
      if (!ADDON_CONDITION.test(lineAt(m.index))) return Number(m[1]) / 100;
    }
  }
  return null;
}

/** Application period. "2026. 6월 23일 ~ 7월 6일" -> {start, end} (a single year is reused for the end date). */
function parsePeriod(text) {
  const m = text.match(
    /(\d{4})[.\s]*(\d{1,2})\s*월\s*(\d{1,2})\s*일\s*~\s*(?:(\d{4})[.\s]*)?(\d{1,2})\s*월\s*(\d{1,2})\s*일/,
  );
  if (!m) return {};
  const pad = (n) => String(n).padStart(2, "0");
  return {
    periodStart: `${m[1]}-${pad(m[2])}-${pad(m[3])}`,
    periodEnd: `${m[4] || m[1]}-${pad(m[5])}-${pad(m[6])}`,
  };
}

const parseCutoff = (text) => {
  const m = text.match(/(\d{2,3})\s*점\s*이상/);
  return m ? Number(m[1]) : null;
};

/** Region rule classified from the eligibility wording of the notice.
 *  hard = must be located in the region / conditional = allowed if the applicant relocates / soft = preference or bonus only / none = no restriction. */
function parseRegionRule(text) {
  const open = text.match(/소재\s*지역\s*제한\s*없음|지역\s*제한\s*없음|전국\s*(?:소재\s*)?(?:기업|창업기업|중소기업)\s*(?:대상|지원|신청\s*가능)/);
  const cond = text.match(
    /(?:본사|지사|연구소|공장|사업장)[^\n]{0,24}이전[^\n]{0,24}(?:조건|완료|참여)|이전\s*완료하는\s*조건|이전\s*조건으로\s*참여|협약\s*(?:체결\s*)?(?:전|이내|후)[^\n]{0,20}(?:본사|지사|사업장|연구소)[^\n]{0,12}이전/,
  );
  const hard = text.match(
    /관내\s*(?:에\s*)?(?:소재|본사|주된)|지역\s*(?:내\s*)?소재\s*기업|소재\s*기업에\s*한(?:함|해)|소재지[^\n]{0,8}(?:이어야|한함)|관내\s*기업에\s*한|(?:서울|부산|대구|인천|광주|대전|울산|세종|경기|강원|충북|충남|전북|전남|경북|경남|제주|충청[남북]|전라[남북]|경상[남북])(?:특별시|광역시|특별자치[시도]|시|도)?\s*(?:소재|관내|내\s*소재|도내|시내)\s*(?:중소기업|소상공인|창업|기업|벤처|법인|사업자|예비)|(?:도내|시내|군내|구내)\s*(?:소재\s*)?(?:중소기업|소상공인|창업|기업|벤처|사업장|본사|공장)|본사\s*(?:또는\s*사업장|및\s*사업장)?[^\n]{0,16}(?:소재|위치)(?:한|하는)\s*(?:기업|중소기업|소상공인|창업기업)/,
  );
  const soft = text.match(/지역\s*기업\s*(?:우대|가점)|소재\s*기업\s*우대|관내\s*기업\s*우대|지역\s*우대|지역\s*가점/);
  // Target lines such as "SMEs located in Gangneung-si" / "SMEs in the Chungbuk region" (cities and counties included).
  const targeted = targetBlocks(text).find((b) => GATES.restrictionPlaces(b).sidos.length);
  const clip = (m) => m[0].replace(/\s+/g, " ").trim().slice(0, 36);
  if (open) return { regionRule: "none", regionEvidence: clip(open) };
  if (cond) return { regionRule: "conditional", regionEvidence: clip(cond) }; // conditional wins
  if (hard) return { regionRule: "hard", regionEvidence: clip(hard) };
  if (targeted) return { regionRule: "hard", regionEvidence: targeted.slice(0, 90) };
  if (soft) return { regionRule: "soft", regionEvidence: clip(soft) };
  return { regionRule: "none", regionEvidence: null };
}

const amountLabel = ({ supportForm, amountMeaning }) => {
  if (supportForm !== "비용보전") return "support amount";
  return /^(?:설비|환경)/.test(amountMeaning ?? "") ? "cost-reimbursement cap" : "fee-support cap";
};
const fmtAmount = (man) => `${(man * 10000).toLocaleString("en-US")} KRW`;

function collectWindows(text, headerRe, span = 900, maxHits = 3) {
  const re = new RegExp(headerRe.source, headerRe.flags.includes("g") ? headerRe.flags : headerRe.flags + "g");
  const chunks = [];
  let m;
  while ((m = re.exec(text)) && chunks.length < maxHits) {
    chunks.push(text.slice(m.index, m.index + span));
  }
  return chunks.join("\n");
}

function matchTags(win, rules, limit) {
  if (!win) return [];
  const out = [];
  for (const [label, re] of rules) {
    if (re.test(win)) {
      out.push(label);
      if (out.length >= limit) break;
    }
  }
  return out;
}

const EVAL_CELL = /^(?:[•◦○\-]\s*)?([가-힣A-Za-z·ㆍ‧/ ]{2,16}?)\s*\(\s*(\d{1,2})\s*점?\s*\)$/;
const EVAL_INLINE = /([가-힣A-Za-z·ㆍ‧]{2,14})\s*\(\s*(\d{1,2})\s*점?\s*\)/g;
const EVAL_CONTEXT = /심의|평가|심사|배점|선정/;

/** Is this group of (item, points) pairs a real scoring table? At least 2 items, total 70..110. */
function validEvalSet(pairs) {
  const seen = new Map();
  for (const [label, score] of pairs) {
    const name = label.replace(/\s+/g, " ").trim();
    if (/가점|감점|합계|총점|소계|만점/.test(name) || seen.has(name)) continue;
    seen.set(name, score);
  }
  const sum = [...seen.values()].reduce((a, b) => a + b, 0);
  if (seen.size < 2 || seen.size > 10 || sum < 70 || sum > 110) return null;
  return [...seen].map(([name, score]) => `${name} ${score}점`);
}

/** Parser for scoring tables in "criterion(25)" cell / one-line form. null when not confident (the plain parser is used instead). */
function parseEvalTable(text) {
  const lines = text.split("\n");
  let block = [];
  let context = "";
  const flush = () => {
    if (!block.length) return null;
    const joined = block.join("\n");
    const pairs = [];
    for (const line of block) {
      for (const cell of line.split("|")) {
        const m = cell.trim().match(EVAL_CELL);
        if (m) pairs.push([m[1], Number(m[2])]);
      }
    }
    block = [];
    return EVAL_CONTEXT.test(context + joined) ? validEvalSet(pairs) : null;
  };
  for (let i = 0; i <= lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.trim().startsWith("|")) {
      if (!block.length) context = lines.slice(Math.max(0, i - 6), i).join("\n");
      block.push(line);
      continue;
    }
    const fromTable = flush();
    if (fromTable) return fromTable;
    if (EVAL_CONTEXT.test(line)) {
      const pairs = [...line.matchAll(EVAL_INLINE)].map((m) => [m[1], Number(m[2])]);
      const inline = pairs.length >= 3 ? validEvalSet(pairs) : null;
      if (inline) return inline;
    }
  }
  return null;
}

// -- Situational preconditions ---------------------------------
const SITUATIONS = [
  ["분쟁·소송 진행", /(?:분쟁|소송|사건|심판|조정|중재)[^\n]{0,24}(?:진행|계류)/],
  ["피해 발생", /피해\s*(?:발생|사실)?\s*(?:여부|확인)/],
  ["수출 실적 보유", /수출\s*실적[^\n]{0,10}(?:보유|유무|있)/],
  ["인증 보유", /인증[^\n]{0,10}(?:보유|취득)\s*(?:여부|기업)/],
  ["기존 협약 수행", /(?:협약|과제)[^\n]{0,10}(?:수행\s*(?:중|여부)|진행\s*중|체결\s*여부)/],
];
const SUITABILITY_CUT = /(?:1\s*개|하나|어느\s*하나)\s*(?:라도)?[^\n]{0,40}(?:부적합|해당하지|미충족|불충족)[^\n]{0,40}제외/;
const TARGET_LINE = /지원\s*대상\s*[:：][^\n]*/;
const TARGET_SITUATIONS = [
  ["분쟁·소송 진행", /(?:분쟁|소송|심판)[^\n]{0,40}진행\s*(?:중|예정)[^\n]{0,60}(?:기업|소상공인)/],
  ["수출 실적 보유", /수출\s*실적(?:이)?\s*(?:있는|보유(?:한)?)\s*(?:중소\s*)?(?:기업|업체)/],
];
const tidy = (s) => s.replace(/\s+/g, " ").trim().slice(0, 90);

/** Only taken from the "suitability review (excluded if any item fails)" block and the target lines, to avoid false hits on preference / bonus wording. */
function extractPreconditions(text) {
  const found = new Map();
  const add = (kind, body, quote) => {
    if (!found.has(kind)) found.set(kind, { kind, text: tidy(body), quote: tidy(quote), hard: true });
  };

  const headers = /적합성\s*(?:검토|심사|평가)/g;
  let h;
  while ((h = headers.exec(text))) {
    const win = text.slice(h.index, h.index + 600);
    const cut = win.match(SUITABILITY_CUT);
    if (!cut) continue;
    for (const part of win.slice(0, cut.index).split(/(?=[①②③④⑤⑥])/)) {
      if (!/^[①②③④⑤⑥]/.test(part)) continue;
      const item = part.slice(1).split(/[|*\n]/)[0];
      for (const [kind, re] of SITUATIONS) if (re.test(item)) add(kind, item, part.split(/[|*\n]/)[0]);
    }
  }

  // Situational preconditions in the target block (line breaks normalised). Integrated notices are skipped: sub-programs differ.
  const head = text.slice(0, 3000);
  if (!GATES.isIntegratedNotice(head.split("\n").slice(0, 12).join(" "), head)) {
    for (const block of targetBlocks(text, 2)) {
      for (const [kind, hit] of GATES.matchPreconditions(block)) add(kind, hit, block);
    }
  }

  const line = text.match(TARGET_LINE)?.[0];
  if (line && !/제외|불가|우대|가점/.test(line)) {
    for (const [kind, re] of TARGET_SITUATIONS) {
      if (re.test(line) && !(kind === "수출 실적 보유" && /또는|예정|희망/.test(line))) {
        add(kind, line.replace(/^[^:：]*[:：]\s*/, ""), line);
      }
    }
  }
  return [...found.values()];
}

// -- Is a business registration required? --------------------------
const BUSINESS_DOCS = [
  ["사업자등록증", /사업자\s*등록증/g],
  ["재무제표", /재무\s*제표/g],
  ["납세증명", /(?:완납|납세)\s*증명/g],
];
const DOC_IF_APPLICABLE_AFTER = /^[^\n|]{0,14}?(?:해당\s*(?:시|자|기업|되는|하는)|기\s*창업|사업자에\s*한|보유\s*(?:시|기업|자))/;
const DOC_IF_APPLICABLE_BEFORE = /(?:기\s*창업자?|해당\s*시|사업자(?:의)?\s*경우)[^\n|]{0,10}$/;
const LEGAL_SME_TARGET =
  /(?:지원|신청|모집|참여)\s*(?:대상|자격)[\s\S]{0,160}?중소기업\s*(?:기본\s*)?법[」』"'\s]{0,3}제\s*2\s*조/;

/** true = registered business required, false = pre-startup applicants allowed (or the document is "if applicable"), null = no evidence. */
function parseApplicantRule(text) {
  if (allowsPreStartup(text)) return { requiresBusinessRegistration: false, applicantBasis: null };
  // Recruiting individual trainees does not require a business even when the document list mentions a registration certificate (for employees).
  if (/(?:교육생|수강생)\s*(?:모집|선발)/.test(text.slice(0, 600))) return { requiresBusinessRegistration: false, applicantBasis: null };
  const win = collectWindows(text, /(?:제출|구비|필수|신청)\s*서류/g, 1000, 3);
  const required = [];
  let conditional = false;
  for (const [label, re] of BUSINESS_DOCS) {
    for (const m of win.matchAll(re)) {
      const after = win.slice(m.index + m[0].length, m.index + m[0].length + 24);
      const before = win.slice(Math.max(0, m.index - 20), m.index);
      if (DOC_IF_APPLICABLE_AFTER.test(after) || DOC_IF_APPLICABLE_BEFORE.test(before)) conditional = true;
      else { required.push(label); break; }
    }
  }
  const numberField = /사업자\s*등록\s*번호(?![^\n]{0,30}(?:해당|없는|예비))/.test(text)
    && !/누구나|일반인|일반\s*시민|구직자|대학생|미취업/.test(text.slice(0, 1500));
  const basis = [
    numberField && !required.length && !conditional ? "신청서의 사업자등록번호 기재란" : null,
    LEGAL_SME_TARGET.test(text) ? "대상이 「중소기업기본법」 제2조 중소기업" : null,
    required.length ? `제출서류 ${required.join("·")}` : null,
  ].filter(Boolean);
  if (basis.length) return { requiresBusinessRegistration: true, applicantBasis: basis.join(" · ") };
  return { requiresBusinessRegistration: conditional ? false : null, applicantBasis: null };
}

// -- Support form, meaning of the amount, self-funding structure ---
const LOAN_HEADER = /(?:네트워크|뷰티|성장|혁신|상생|협력)\s*론(?![가-힣])|정책\s*자금\s*융자(?!\s*(?:제외|제한))/;
const FEE_RATE_RANGE = /수수료(?:의)?\s*(\d{1,3})\s*%\s*(?:~|∼|～|-)\s*(\d{1,3})\s*%[^\n]{0,10}지원/;

const EARMARKED_LIMIT = new RegExp(`${EARMARKED_FUND.source}\\s*[:：][^\\n]{0,24}(?:최대|한도)`);
/** Full notices also contain ratios in budgeting rules, so a ratio table only counts in notices that talk about site / facility subsidies. */
const RATIO_SUBSIDY_TABLE = (text) =>
  /(?:입지|설비\s*(?:투자)?|장비|임대|임차)\s*보조금/.test(text) && RATIO_SUBSIDY.test(text);

/** Classify only clear cases from the body (fee-ratio subsidies). Otherwise the key is omitted; the title-based classifier in conditions.mjs can still be used. */
function parseSupportStructure(text) {
  const out = {};
  const range = text.slice(0, 4000).match(FEE_RATE_RANGE);
  if (range) {
    const lo = Number(range[1]);
    const hi = Number(range[2]);
    if (lo > 0 && lo <= hi && hi <= 100) {
      out.supportForm = "비용보전";
      out.selfRatioRange = [(100 - hi) / 100, (100 - lo) / 100];
      const basis = text.match(/지원\s*비율\s*(\d{1,3})\s*%\s*인\s*경우\s*최대/);
      out.amountMeaning = `수수료 지원 상한${basis ? `(지원비율 ${basis[1]}% 기준)` : ""} — 현금 지급 아님`;
    }
  }
  // "40% of the fee ... supported": reimburses fees already paid, so it is not a cash grant.
  if (!out.supportForm && /수수료의\s*\d{1,3}\s*%\s*(?:를|까지)?[^\n%]{0,30}지원/.test(text.slice(0, 4000))) out.supportForm = "비용보전";
  // A "...론" product name or policy-fund loan in the heading is a loan with repayment. Words in the cost table of the body are not used.
  if (!out.supportForm && LOAN_HEADER.test(text.slice(0, 300))) out.supportForm = "융자·보증";
  // A subsidy table covering a ratio of facility / site / rent costs, or an earmarked environment fund: the cap is not cash received.
  if (!out.supportForm && RATIO_SUBSIDY_TABLE(text)) {
    out.supportForm = "비용보전";
    out.amountMeaning = "설비·입지·임차 비용의 일정 비율 보전 상한 — 순수 현금 유입 아님";
  }
  if (!out.supportForm && EARMARKED_LIMIT.test(text)) {
    out.supportForm = "비용보전";
    out.amountMeaning = "환경개선금 상한 — 용도 지정 지원, 순수 현금 유입 아님";
  }
  const notes = [
    out.selfRatioRange && /부가\s*(?:가치)?\s*세[^\n]{0,24}(?:별도|지원\s*제외|부담)/.test(text) ? "부가세 별도 부담" : null,
    /자부담(?:금)?에서\s*(?:우선\s*|선\s*)(?:처리|차감|공제)/.test(text) ? "중도포기 시 자부담금에서 선처리 후 정산(현금 유입 아닌 선지출)" : null,
  ].filter(Boolean);
  if (notes.length) out.selfRatioNote = notes.join(" · ");
  return out;
}

/** Four notice guide lists (evaluation criteria, bonus points, exclusions, required documents): zero LLM tokens. */
function extractGuide(text) {
  const evalWin = collectWindows(text, /(?:평가\s*항목|심사\s*기준|평가\s*기준|심사\s*항목|선정\s*기준|배점)/g, 900, 3);
  const evalCriteria = [];
  if (evalWin) {
    const seen = new Set();
    const scoreRe = /([가-힣A-Za-z·/ ]{2,16})\s*[\(\|:]?\s*(\d{1,2})\s*(점|%)(?!\s*이상)/g;
    let m;
    while ((m = scoreRe.exec(evalWin)) && evalCriteria.length < 5) {
      const label = m[1].replace(/\s+/g, " ").replace(/^[|\-·•\d.\s]+/, "").trim();
      const score = Number(m[2]);
      if (
        label.length < 2 ||
        score < 5 ||
        score > 90 ||
        /(?:총|합계|계|소계|만점|최대|최소|가점|감점|부담|비율|기준|점수|이상|이하|미만|이내|소요액|등록료|출석률|보조율|지원율|자부담|지원금)$/.test(label) ||
        /^(?:약|년|월|일|회|명|건)$/.test(label)
      ) continue;
      if (!/[가-힣A-Za-z]{2,}/.test(label)) continue;
      if (seen.has(label)) continue;
      seen.add(label);
      evalCriteria.push(`${label} ${score}${m[3]}`);
    }
  }

  const bonusWin = collectWindows(text, /(?:우대\s*사항|가점\s*(?:항목|사항|부여|기준))/g, 900, 3);
  const bonusPoints = matchTags(
    bonusWin,
    [
      ["여성기업", /여성\s*기업|여성\s*대표/],
      ["벤처·이노비즈", /벤처\s*기업|이노비즈|메인비즈/],
      ["특허·지식재산권", /특허|지식\s*재산|실용신안|디자인\s*등록/],
      ["수출 실적", /수출\s*실적|수출\s*유망|수출\s*초보/],
      ["청년 대표", /청년\s*(?:대표|창업|기업)/],
      ["사회적·소셜벤처", /사회적\s*기업|소셜\s*벤처|사회적\s*경제/],
      ["지역 소재", /지역\s*소재|관내\s*기업|지역\s*기업/],
      ["고용 창출", /고용\s*창출|일자리\s*우수|신규\s*고용|채용/],
      ["장애인기업", /장애인\s*기업|장애인/],
      ["초격차·딥테크", /초격차|딥테크|신산업|AI|탄소\s*중립/],
    ],
    5,
  );

  const exclWin = collectWindows(text, /(?:지원|신청|참여)\s*제외|제외\s*대상|신청\s*제한|참여\s*제한/g, 1000, 3);
  const exclusions = matchTags(
    exclWin,
    [
      ["국세·지방세 체납", /국세|지방세|체납/],
      ["채무불이행·신용불량", /채무\s*불이행|신용\s*불량|금융\s*기관.*규제|연체/],
      ["휴·폐업 기업", /휴업|폐업/],
      ["타 사업 중복 수혜", /중복\s*(?:지원|수혜)|동일\s*(?:과제|사업)|기\s*지원|기\s*수혜/],
      ["참여제한 제재 중", /참여\s*제한|제재\s*기간/],
      ["유흥·사행·부동산업 제외", /유흥|사행|도박|부동산업|금융업/],
    ],
    5,
  );

  const docsWin = collectWindows(text, /(?:제출|구비|필수|신청)\s*서류/g, 1000, 3);
  const requiredDocs = matchTags(
    docsWin,
    [
      ["사업계획서", /사업\s*계획서/],
      ["사업자등록증", /사업자\s*등록증/],
      ["법인등기부등본", /등기부\s*등본|법인\s*등기/],
      ["재무제표·부가세증명", /재무\s*제표|부가가치세|매출\s*증명/],
      ["국세·지방세 완납증명서", /완납\s*증명|납세\s*증명/],
      ["4대보험 가입자명부", /4대\s*보험|가입자\s*명부/],
      ["중소·소상공인 확인서", /중소기업\s*확인서|소상공인\s*확인서/],
      ["발표자료(IR/PT)", /발표\s*자료|(?<![A-Za-z])(?:IR|PPT)(?![A-Za-z])|피칭/],
      ["견적서", /견적서|비교\s*견적/],
      ["지식재산권 증빙", /특허\s*등록|출원\s*사실|지식\s*재산권/],
    ],
    6,
  );

  const tableCriteria = parseEvalTable(text);

  if (!tableCriteria && !evalCriteria.length && !bonusPoints.length && !exclusions.length && !requiredDocs.length) {
    return null;
  }
  return { evalCriteria: tableCriteria ?? evalCriteria, bonusPoints, exclusions, requiredDocs };
}

/**
 * Amounts, self-funding, schedule and region extracted from the full text of an integrated notice belong to one
 * sub-program in the list; they are not attached to the parent notice (same rule conditions.mjs applies to preconditions).
 */
const SUBPROGRAM_BLANK = { amount: null, selfRatio: null, periodStart: null, periodEnd: null, selectionCutoff: null };
const SUBPROGRAM_SUPPORT_KEYS = ["selfRatioRange", "selfRatioNote", "amountMeaning"];

/**
 * Extracted body + table text (any format: HWP / PDF ...) -> structured fields. Reused by verify-batch.
 * @param {string} text
 * @param {string} [sourceLabel]
 * @param {{ title?: string | null, summary?: string | null } | null} [grant] used to detect integrated notices
 */
export function extractGrantFields(text, sourceLabel = "notice attachment", grant = null) {
  const integrated = Boolean(grant) && GATES.isIntegratedNotice(grant.title, grant.summary);
  const parsed = {
    amount: parseAmountMan(text), selfRatio: parseSelfRatio(text), ...parsePeriod(text), selectionCutoff: parseCutoff(text),
  };
  const { amount, selfRatio, periodStart, periodEnd, selectionCutoff } = integrated ? SUBPROGRAM_BLANK : parsed;
  const support = parseSupportStructure(text);
  if (integrated) for (const key of SUBPROGRAM_SUPPORT_KEYS) delete support[key];
  const preconditions = integrated ? [] : extractPreconditions(text);
  const applicant = parseApplicantRule(text);
  const targets = integrated ? [] : targetBlocks(text, 3);
  const businessAge = integrated ? null : parseBusinessAge(targets.join(" ") || text.slice(0, 3000));
  const applicantTypes = targets.length ? parseApplicantTypes(targets.join(" ")) : [];
  const { regionRule, regionEvidence } = integrated ? { regionRule: "none", regionEvidence: null } : parseRegionRule(text);
  const guide = extractGuide(text);

  // Is the amount per company or per consortium? The key is omitted when the text gives no evidence.
  const amountUnit = amountUnitOf(text, amount);

  const parts = [
    amount != null ? `${amountLabel(support)} ${fmtAmount(amount)}` : null,
    selfRatio != null ? `self-funding ${Math.round(selfRatio * 100)}%` : null,
    periodEnd ? `applications until ${periodEnd}` : null,
    selectionCutoff ? `selection cutoff ${selectionCutoff} points` : null,
    regionEvidence ? `region: ${regionEvidence}` : null,
  ].filter(Boolean);

  const hasSubstantive = parts.length > 0;
  const verified = hasSubstantive;
  const evidence = hasSubstantive ? `${sourceLabel} — ${parts.join(" · ")}` : null;

  return {
    verified,
    amount,
    selfRatio,
    deadline: periodEnd || null,
    periodStart: periodStart || null,
    selectionCutoff,
    regionRule,
    regionEvidence,
    guide,
    evidence,
    // The fields below are only written when there is evidence (omit the key when unknown; never fill in defaults).
    ...support,
    ...(amountUnit ? { amountUnit } : {}),
    ...(preconditions.length ? { preconditions } : {}),
    ...(applicant.requiresBusinessRegistration != null
      ? { requiresBusinessRegistration: applicant.requiresBusinessRegistration }
      : {}),
    ...(applicant.applicantBasis ? { applicantBasis: applicant.applicantBasis } : {}),
    ...(allowsPreStartup(text) ? { preStartupAllowed: true } : {}),
    ...(businessAge ? { businessAge } : {}),
    ...(applicantTypes.length ? { applicantTypes } : {}),
  };
}

async function main() {
  const argv = process.argv.slice(2);
  const [id, file] = argv.filter((a) => !a.startsWith("--"));
  if (!id || !file) {
    console.error("usage: node src/extract-fields.mjs <grantId> <file.hwp> [--data-dir=./data]");
    process.exit(1);
  }
  const { body, tables } = await extractHwp(file);
  const text = body + "\n" + tables.map(tableToMarkdown).join("\n");
  const out = { id, verifiedFrom: file.split("/").pop(), ...extractGrantFields(text, "notice HWP") };

  const dir = resolvePaths({ argv }).verified;
  mkdirSync(dir, { recursive: true });
  const path = `${dir}/${safeId(id)}.json`;
  writeFileSync(path, JSON.stringify(out, null, 2));
  console.log("ok: fields extracted (zero LLM tokens) ->", path);
  console.log(JSON.stringify(out, null, 2));
}

// main() only when run directly - importing extractGrantFields (verify-batch) must have no side effects
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error("fields failed:", e.message); process.exit(1); });
}
