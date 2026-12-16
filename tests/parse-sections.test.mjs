// Tests for parse_sections.py (zero-LLM sections, contacts, seriesKey, priority input) and its pipeline integration.
// Run: node --test tests/parse-sections.test.mjs
// All names, phone numbers and e-mail addresses below are synthetic.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildLlmInput, INPUT_LIMIT, prepare, PROMPT_VERSION, verifyLlmExtraction } from "../src/extract-llm.mjs";
import { sectionTags } from "../src/verify-batch.mjs";

const SCRIPT = fileURLToPath(new URL("../python/parse_sections.py", import.meta.url));
const run = (args, input = "") => execFileSync("python3", [SCRIPT, ...args], { input, encoding: "utf8" });
const parse = (body, title = "") => JSON.parse(run(["-", `--title=${title}`, "--json"], body));
const seriesKey = (title) => parse("", title).seriesKey;

const NOTICE = `2026년 AI 바우처 지원사업 모집 공고
□ 지원대상
ㅇ 업력 7년 이내 중소기업
ㅇ 지원대상으로 선정된 기업은 협약을 체결해야 함
□ 지원제외 대상
- 국세 체납 중인 기업
□ 지원내용
ㅇ 기업당 최대 5천만원, 자부담 20%
□ 평가기준
- 가점: 여성기업 3점
□ 제출서류
- 사업계획서 1부
- 온라인 신청: https://example-agency.or.kr/apply
□ 문의처
ㅇ 시험데이터진흥원 데이터지원팀 02-1234-5670, 1357 / ai@example-agency.or.kr
ㅇ Fax. 02-999-8888
[별지 제1호 서식] 참여 신청서
성명: 홍길동 010-1234-5678 hong@example.test
`;

test("section split: eligibility, exclusions, funding, evaluation, documents, contact, forms", () => {
  const { sections } = parse(NOTICE);
  assert.match(sections.eligibility, /업력 7년 이내/);
  assert.match(sections.eligibility, /선정된 기업은 협약/, "'지원대상으로' inside a sentence is not a new heading");
  assert.match(sections.exclusions, /국세 체납/);
  assert.doesNotMatch(sections.eligibility, /국세 체납/);
  assert.match(sections.funding, /자부담 20%/);
  assert.match(sections.evaluation, /여성기업/);
  assert.match(sections.documents, /사업계획서/);
  assert.match(sections.contact, /데이터지원팀/);
  assert.match(sections.boilerplate, /참여 신청서/);
});

test("contact: phones, e-mails, organisation, apply URLs; fax numbers and form examples are excluded", () => {
  const { contact } = parse(NOTICE);
  assert.deepEqual(contact.phones, ["02-1234-5670", "1357"]);
  assert.deepEqual(contact.emails, ["ai@example-agency.or.kr"]);
  assert.deepEqual(contact.applyUrls, ["https://example-agency.or.kr/apply"]);
  assert.equal(contact.org, "시험데이터진흥원");
  assert.equal(contact.dept, "데이터지원팀");
});

test("phone normalisation: parentheses, dots, 070, hotlines, max 4, duplicates removed, http apply URLs excluded", () => {
  const { contact } = parse("문의: 02)5555-0101, (042) 123.4567, 070-5555-0102, 1600-0000, 02-5555-0101, 031-111-2222\n신청: http://insecure.or.kr/apply");
  assert.deepEqual(contact.phones, ["02-5555-0101", "042-123-4567", "070-5555-0102", "1600-0000"]);
  assert.deepEqual(contact.applyUrls, []);
});

test("dates and amounts are not phone numbers", () => {
  assert.deepEqual(parse("접수기간: 2026-01-02 ~ 2026-12-31\n지원금 1,357만원, 사업자번호 123-45-67890\n문의: 추후 안내").contact.phones, []);
});

test("seriesKey: year, round, region and revision marks are stripped so rounds of one program group together", () => {
  const base = seriesKey("AI 바우처 지원사업 참여기업 모집 공고");
  for (const title of [
    "[서울] 2026년 제2차 AI 바우처 지원사업 참여기업 모집 수정공고",
    "2025년 AI 바우처 지원사업 모집 연장 공고(예비)",
    "(재공고) 2026년 상반기 AI 바우처 지원사업 추가 모집 안내",
    "'26년 3차 AI 바우처 지원사업 공고",
  ]) assert.equal(seriesKey(title), base, title);
  assert.notEqual(seriesKey("2026년 데이터 바우처 지원사업 공고"), base);
});

test("seriesKey: meaningful numbers are kept", () => {
  assert.match(seriesKey("2026년 4차 산업혁명 선도기업 지원사업 공고"), /4차산업혁명/);
  assert.notEqual(seriesKey("창업 7년 이내 기업 지원사업"), seriesKey("창업 3년 이내 기업 지원사업"));
});

const filler = (label, n) => Array.from({ length: n }, (_, i) => `${label} ${i + 1}번째 줄 — 인사말과 사업 추진 배경에 대한 긴 설명 문장입니다.`).join("\n");
const LONG = [
  "[별지 제1호 서식] 개인정보 수집·이용 동의서", filler("동의서", 90),
  "□ 추진배경", filler("배경", 130),
  "□ 지원대상", "ㅇ 서울 소재 창업 7년 이내 기업",
  "□ 지원내용", "ㅇ 기업당 최대 3천만원, 자부담 30% 이상",
  "□ 지원제외 대상", "- 금융기관 채무불이행 중인 기업은 신청할 수 없음",
].join("\n");

test("--prioritize-text --limit=4500 skips leading boilerplate forms and keeps the later exclusion / funding sections verbatim", () => {
  assert.ok(LONG.length > INPUT_LIMIT * 1.5);
  assert.ok(!LONG.slice(0, INPUT_LIMIT).includes("채무불이행"));
  const out = run(["-", "--prioritize-text", "--limit=4500"], LONG);
  assert.ok(out.length <= 4500, String(out.length));
  for (const quote of ["서울 소재 창업 7년 이내 기업", "금융기관 채무불이행 중인 기업은 신청할 수 없음", "자부담 30% 이상"]) assert.ok(out.includes(quote), quote);
  assert.ok(out.indexOf("서울 소재") < out.indexOf("채무불이행") && out.indexOf("채무불이행") < out.indexOf("자부담 30%"), "eligibility → exclusions → funding");
  assert.ok(!out.includes("동의서 1번째"), "boilerplate excluded");
  for (const line of out.split("\n").filter(Boolean)) assert.ok(LONG.includes(line), `line not in the source: ${line}`);
});

test("a quote from the priority-section input passes verifyLlmExtraction unchanged", () => {
  const grant = { title: "긴 공고", summary: "요약" };
  const input = buildLlmInput(grant, LONG, { prioritize: (body, limit) => run(["-", "--prioritize-text", `--limit=${limit}`], body).trim() });
  assert.equal(input.mode, "prioritized");
  assert.ok(input.chars <= INPUT_LIMIT);
  const quote = "금융기관 채무불이행 중인 기업은 신청할 수 없음";
  assert.ok(input.text.includes(quote));
  const out = verifyLlmExtraction({ excludedTargets: [{ text: "채무불이행 기업", quote }] }, [grant.title, grant.summary, LONG]);
  assert.equal(out.excludedTargets.length, 1);
});

test("prepare: priority input only for new / force / --prioritized long bodies; the sourceHash of existing results is kept", () => {
  const dir = mkdtempSync(join(tmpdir(), "krgi-parse-sections-"));
  try {
    const dirs = { verified: join(dir, "verified"), extracted: join(dir, "extracted") };
    mkdirSync(dirs.verified);
    mkdirSync(dirs.extracted);
    const grant = { id: "bizinfo:T1", title: "긴 공고", summary: "요약" };
    const config = { provider: "anthropic", model: "claude-haiku-4-5" };
    writeFileSync(join(dirs.extracted, "bizinfo_T1.md"), `# 머리말\n---\n${LONG}`);
    const fresh = prepare(grant, config, dirs);
    assert.equal(fresh.input.mode, "prioritized");

    const save = (llm) => writeFileSync(join(dirs.verified, "bizinfo_T1.json"), JSON.stringify({ id: grant.id, llm }));
    const plain = buildLlmInput(grant, readFileSync(join(dirs.extracted, "bizinfo_T1.md"), "utf8"));
    save({ sourceHash: "x", promptVersion: PROMPT_VERSION, model: "claude-haiku-4-5", bodyChars: LONG.length });
    assert.equal(prepare(grant, config, dirs).input.text, plain.text, "existing results keep the default input");
    assert.equal(prepare(grant, config, dirs, INPUT_LIMIT, { force: true }).input.mode, "prioritized");
    assert.equal(prepare(grant, config, dirs, INPUT_LIMIT, { prioritized: true }).input.mode, "prioritized");
    assert.equal(prepare(grant, config, dirs, 12000, { force: true }).input.mode, undefined, "the wide second-pass input is unchanged");

    save({ sourceHash: fresh.hash, promptVersion: PROMPT_VERSION, model: "claude-haiku-4-5", bodyChars: LONG.length, inputMode: "prioritized" });
    assert.equal(prepare(grant, config, dirs).cached, true, "a result stored from the priority input is not requested again");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("batch tagging adds only contact and seriesKey and keeps existing fields", () => {
  const dir = mkdtempSync(join(tmpdir(), "krgi-parse-sections-batch-"));
  try {
    mkdirSync(join(dir, "v"));
    mkdirSync(join(dir, "e"));
    const original = { id: "bizinfo:T2", verifiedFrom: "a.pdf", verified: true, llm: { bodyChars: 10 }, extractMeta: { status: "ok" } };
    writeFileSync(join(dir, "v", "bizinfo_T2.json"), JSON.stringify(original, null, 2));
    writeFileSync(join(dir, "e", "bizinfo_T2.md"), `<!-- id: bizinfo_T2 -->\n# t\n\n- 기관: x\n- sha256: 00\n\n---\n\n${NOTICE}`);
    writeFileSync(join(dir, "g.json"), JSON.stringify({ grants: [{ id: "bizinfo:T2", title: "2026년 AI 바우처 지원사업 공고" }] }));
    const args = ["--batch", `--grants=${join(dir, "g.json")}`, `--verified=${join(dir, "v")}`, `--extracted=${join(dir, "e")}`];
    assert.equal(JSON.parse(run(args)).counts.changed, 1);
    const { contact, seriesKey: key, ...rest } = JSON.parse(readFileSync(join(dir, "v", "bizinfo_T2.json"), "utf8"));
    assert.deepEqual(rest, original);
    assert.equal(key, "ai바우처지원사업");
    assert.ok(contact.phones.includes("02-1234-5670"));
    assert.equal(JSON.parse(run(args)).counts.changed, 0, "second run changes nothing");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verify-batch sectionTags: only seriesKey when there is no contact", () => {
  assert.deepEqual(Object.keys(sectionTags("□ 지원내용\nㅇ 교육 지원", "2026년 교육 지원사업 공고")), ["seriesKey"]);
  assert.deepEqual(Object.keys(sectionTags(NOTICE, "2026년 AI 바우처 지원사업 공고")), ["contact", "seriesKey"]);
});
