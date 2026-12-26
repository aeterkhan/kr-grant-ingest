// Public dataset exporter: allowlist, provenance, terms and contact redaction. Synthetic input only, offline.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { TERMS, assertNoContactData, buildDataset, hasContactPattern, recordOf, redactContacts } from "../src/export-dataset.mjs";

const SCRIPT = fileURLToPath(new URL("../src/export-dataset.mjs", import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "krgi-export-test-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

// -- synthetic fixtures (all names, numbers and addresses are invented) ----------------------------
const GRANT = {
  id: "bizinfo:PBLN_SYNTH_1",
  source: "bizinfo",
  sourceUrl: "https://www.bizinfo.go.kr/web/lay1/bbs/S1T122C128/AS/74/view.do?pblancId=PBLN_SYNTH_1",
  title: "2026년 시험용 창업 지원사업 공고",
  org: "시험기관",
  category: "창업",
  region: "부산",
  target: "중소기업",
  kind: "program",
  deadline: "2026-07-15",
  postedAt: "2026-06-20",
  summary: "시험용 요약입니다. 자세한 사항은 문의처: 홍길동 담당자 051-123-4567 / hong@example.test 로 연락. 지원대상은 부산 소재 기업.",
  attachments: [{ name: "공고문.hwp@서식.hwp", url: "https://www.bizinfo.go.kr/cmm/fms/getImageFile.do?atchFileId=F1@https://www.bizinfo.go.kr/cmm/fms/getImageFile.do?atchFileId=F2" }],
  raw: { refrncNm: "홍길동 02-123-4567", secret: "RAW_PAYLOAD_MARKER", bsnsSumryCn: "RAW_PAYLOAD_MARKER" },
};
const VERIFIED = {
  id: GRANT.id,
  verifiedFrom: "공고문.hwp",
  verified: true,
  amount: 3000,
  amountUnit: "per-company",
  supportForm: "비용보전",
  selfRatio: 0.2,
  selfRatioRange: [0.1, 0.3],
  selfRatioNote: "SELF_NOTE_MARKER",
  periodStart: "2026-07-01",
  deadline: "2026-07-15",
  regionRule: "hard",
  regionEvidence: "부산 지역 소재 중소기업",
  requiresBusinessRegistration: true,
  preStartupAllowed: true,
  businessAge: { years: 7, relation: "within", quote: "QUOTE_MARKER" },
  applicantTypes: ["sme"],
  preconditions: [{ kind: "컨소시엄 구성", text: "컨소시엄을 구성하여", quote: "QUOTE_MARKER", hard: true }],
  guide: { exclusions: ["국세·지방세 체납"], requiredDocs: ["사업계획서"], evalCriteria: ["EVAL_MARKER 30점"], bonusPoints: ["BONUS_MARKER"] },
  ob: { a: "high", b: "low" },
  evidence: "EVIDENCE_MARKER",
  extractMeta: { status: "ok", method: "ocr-tesseract" },
  contact: { org: "시험진흥원", dept: "시험팀", phones: ["02-1234-5678"], emails: ["person@example.test"] },
  seriesKey: "SERIES_MARKER",
  llm: {
    provider: "anthropic", model: "test-model", promptVersion: "p1", extractedAt: "2026-06-21T00:00:00Z", sourceHash: "HASH_MARKER", bodyChars: 1234,
    applicantTypes: ["법인"], requiresBusinessRegistration: true, businessQuote: "LLM_QUOTE_MARKER",
    industryExclusive: true, targetIndustries: ["식품"], industryQuote: "LLM_QUOTE_MARKER", industryCodes: ["food"],
    supportForm: "바우처", supportFormQuote: "LLM_QUOTE_MARKER", isPerCompanyCashGrant: false, isNonGrantNotice: false,
    preconditions: [{ kind: "인증 보유", text: "인증 보유", quote: "LLM_QUOTE_MARKER", hard: true }],
    excludedTargets: [{ text: "유흥업", quote: "LLM_QUOTE_MARKER" }],
  },
};
const GRANT2 = { id: "kstartup:123", source: "kstartup", sourceUrl: "https://www.k-startup.go.kr/x", title: "K 시험", org: null, kind: "program", attachments: [], summary: "요약 02-1234-5678" };
const GRANT3 = { id: "ccei:9", source: "ccei", sourceUrl: "https://ccei.creativekorea.or.kr/x", title: "C 시험", kind: "program", attachments: [] };
const read = (id) => (id === GRANT.id ? VERIFIED : null);
const dataset = (opts) => buildDataset({ collectedAt: "2026-06-21T00:00:00Z", grants: [GRANT, GRANT2, GRANT3] }, read, opts);
const text = (d) => JSON.stringify(d);

describe("redactContacts", () => {
  it("removes e-mails, phone numbers (all common shapes) and the clause after a contact label", () => {
    assert.equal(hasContactPattern(redactContacts("문의 02-1234-5678 로")), false);
    for (const s of ["a.b+c@example.test", "02-123-4567", "(02) 123-4567", "02)123-4567", "010 1234 5678", "010.1234.5678", "031-1234-5678", "+82-2-123-4567", "1588-1234"]) {
      assert.equal(hasContactPattern(redactContacts(`앞 ${s} 뒤`)), false, s);
    }
    const out = redactContacts("지원대상은 중소기업. 문의처: 홍길동 팀장 051-123-4567 hong@example.test. 접수는 7월");
    assert.ok(!/홍길동|051|@/.test(out), out);
    assert.match(out, /지원대상은 중소기업/);
    assert.match(out, /접수는 7월/);
  });
  it("leaves dates, amounts and business numbers alone", () => {
    const s = "2026-07-15 마감, 지원금 1,357만원, 사업자번호 123-45-67890, 2026.07.01 ~ 07.15";
    assert.equal(redactContacts(s), s);
  });
});

describe("recordOf / buildDataset: allowlist", () => {
  const rec = recordOf(GRANT, VERIFIED);
  const json = text(rec);

  it("exports the documented public fields", () => {
    for (const k of ["id", "source", "sourceUrl", "title", "org", "category", "region", "target", "kind", "postedAt", "deadline", "summary", "attachments", "terms", "extraction", "conditions", "contact"]) {
      assert.ok(k in rec, k);
    }
    assert.deepEqual(rec.attachments.map((a) => a.name), ["공고문.hwp", "서식.hwp"]);
    assert.ok(rec.attachments.every((a) => /^https:\/\/www\.bizinfo\.go\.kr\//.test(a.url)));
  });
  it("never exports raw payloads, the obligation breakdown, internals, quotes or scoring-like lists", () => {
    for (const marker of ["RAW_PAYLOAD_MARKER", "SELF_NOTE_MARKER", "QUOTE_MARKER", "EVAL_MARKER", "BONUS_MARKER", "EVIDENCE_MARKER", "SERIES_MARKER", "HASH_MARKER"]) {
      assert.ok(!json.includes(marker), marker);
    }
    for (const key of ['"ob"', '"raw"', '"selfRatio"', '"selfRatioRange"', '"seriesKey"', '"phones"', '"emails"', '"dept"', '"verifiedFrom"', '"llm"']) {
      assert.ok(!json.includes(key), key);
    }
    assert.ok(!json.includes("자부담") && !json.includes("환수"), "no obligation / co-funding vocabulary");
  });
  it("keeps only the organisation name of the contact block", () => {
    assert.deepEqual(rec.contact, { extraction: "deterministic", org: "시험진흥원" });
  });
  it("redacts contact data inside free text fields", () => {
    assert.ok(!/홍길동|051-|hong@/.test(rec.summary), rec.summary);
    assert.match(rec.summary, /시험용 요약/);
    assert.equal(hasContactPattern(JSON.stringify(rec.conditions)), false);
  });
  it("drops a contact org that looks like a person or carries numbers", () => {
    assert.equal(recordOf(GRANT, { ...VERIFIED, contact: { org: "홍길동 010-1234-5678" } }).contact, undefined);
    assert.equal(recordOf(GRANT, { ...VERIFIED, contact: { org: "a@b.co" } }).contact, undefined);
  });
  it("condition fields are deterministic, typed and use English codes", () => {
    const c = rec.conditions;
    assert.equal(c.extraction, "deterministic");
    assert.equal(c.supportAmountKrw, 30_000_000);
    assert.equal(c.amountUnit, "per-company");
    assert.equal(c.supportForm, "cost-reimbursement");
    assert.equal(c.periodStart, "2026-07-01");
    assert.equal(c.periodEnd, "2026-07-15");
    assert.equal(c.textSource, "ocr");
    assert.deepEqual(c.region, { rule: "hard", sidos: ["부산"], evidence: "부산 지역 소재 중소기업" });
    assert.equal(c.businessRegistrationRequired, true);
    assert.equal(c.preStartupAllowed, true);
    assert.deepEqual(c.businessAge, { years: 7, relation: "within" });
    assert.deepEqual(c.preconditions, [{ kind: "컨소시엄 구성", text: "컨소시엄을 구성하여" }]);
    assert.deepEqual(c.exclusionTags, ["국세·지방세 체납"]);
  });
  it("a record without a verified result has no conditions group", () => {
    assert.equal(recordOf(GRANT2, null).conditions, undefined);
  });
});

describe("provenance and LLM flag", () => {
  it("LLM fields are excluded by default", () => {
    const d = dataset();
    assert.equal(d.includesLlmFields, false);
    assert.ok(d.announcements.every((r) => !("llm" in r)));
    assert.ok(!text(d).includes('"extraction":"llm"'));
  });
  it("with includeLlm they form their own group marked extraction=llm, without quotes", () => {
    const d = dataset({ includeLlm: true });
    const rec = d.announcements.find((r) => r.id === GRANT.id);
    assert.equal(d.includesLlmFields, true);
    assert.equal(rec.llm.extraction, "llm");
    assert.equal(rec.llm.model, "test-model");
    assert.equal(rec.llm.supportForm, "voucher");
    assert.deepEqual(rec.llm.excludedTargets, ["유흥업"]);
    assert.ok(!text(rec).includes("LLM_QUOTE_MARKER"));
    assert.ok(!("sourceHash" in rec.llm) && !("bodyChars" in rec.llm));
    assert.equal(rec.conditions.extraction, "deterministic", "regex group stays separate");
    assert.equal(rec.extraction, "deterministic");
  });
  it("every field group carries an extraction mark", () => {
    const rec = dataset({ includeLlm: true }).announcements.find((r) => r.id === GRANT.id);
    for (const group of [rec, rec.conditions, rec.contact, rec.llm]) assert.ok(["deterministic", "llm"].includes(group.extraction));
  });
});

describe("terms", () => {
  it("bizinfo records say non-commercial; data.go.kr records say 이용허락범위 제한 없음", () => {
    const by = Object.fromEntries(dataset().announcements.map((r) => [r.source, r.terms]));
    assert.equal(by.bizinfo, "bizinfo: non-commercial use only");
    assert.equal(by.kstartup, "data.go.kr: 이용허락범위 제한 없음");
    assert.match(by.ccei, /^unverified/);
    assert.equal(TERMS["bizinfo-event"], "bizinfo: non-commercial use only");
    assert.equal(TERMS.gov24, "data.go.kr: 이용허락범위 제한 없음");
    assert.equal(TERMS.mss24, "data.go.kr: 이용허락범위 제한 없음");
  });
});

describe("output assertion and CLI", () => {
  it("assertNoContactData rejects leftovers but ignores URLs", () => {
    assert.throws(() => assertNoContactData({ announcements: [{ summary: "call 02-1234-5678" }] }), /contact-like/);
    assert.throws(() => assertNoContactData({ announcements: [{ title: "mail me a@b.co" }] }), /contact-like/);
    assertNoContactData({ announcements: [{ sourceUrl: "https://x.test/a?tel=02-1234-5678", attachments: [{ url: "https://x.test/02-1234-5678" }] }] });
  });
  it("the CLI writes announcements.json, per-source NDJSON and NOTICE.md; --sources filters", () => {
    const data = join(tmp, "data");
    const out = join(tmp, "dataset");
    mkdirSync(join(data, "verified"), { recursive: true });
    writeFileSync(join(data, "grants.json"), JSON.stringify({ collectedAt: "2026-06-21T00:00:00Z", grants: [GRANT, GRANT2, GRANT3] }));
    writeFileSync(join(data, "verified", "bizinfo_PBLN_SYNTH_1.json"), JSON.stringify(VERIFIED));
    execFileSync("node", [SCRIPT, `--data-dir=${data}`, `--dataset-dir=${out}`, "--sources=bizinfo,kstartup"]);
    const all = JSON.parse(readFileSync(join(out, "announcements.json"), "utf8"));
    assert.equal(all.count, 2);
    assert.deepEqual(Object.keys(all.bySource).sort(), ["bizinfo", "kstartup"]);
    assert.equal(all.schemaVersion, "1.0");
    assert.ok(all.announcements.every((r) => !("llm" in r)));
    const lines = readFileSync(join(out, "by-source", "bizinfo.ndjson"), "utf8").trim().split("\n");
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0]).id, GRANT.id);
    assert.match(readFileSync(join(out, "NOTICE.md"), "utf8"), /non-commercial/);
    assert.ok(!readFileSync(join(out, "announcements.json"), "utf8").includes("RAW_PAYLOAD_MARKER"));
  });
  it("--include-llm adds the llm group in the CLI too", () => {
    const data = join(tmp, "data");
    const out = join(tmp, "dataset-llm");
    execFileSync("node", [SCRIPT, `--data-dir=${data}`, `--dataset-dir=${out}`, "--include-llm", "--sources=bizinfo"]);
    const all = JSON.parse(readFileSync(join(out, "announcements.json"), "utf8"));
    assert.equal(all.announcements[0].llm.extraction, "llm");
  });
});

import { stripCredentialParams } from "../src/export-dataset.mjs";
import { test as plainTest } from "node:test";
import assertStrict from "node:assert/strict";

plainTest("attachment links drop source-issued download tokens but keep the file identifiers", () => {
  const raw = "https://www.bizinfo.go.kr/cmm/fms/getImageFile.do?atchFileId=FILE_1&fileSn=0&downloadToken=eyJ.abc.def";
  assertStrict.equal(stripCredentialParams(raw), "https://www.bizinfo.go.kr/cmm/fms/getImageFile.do?atchFileId=FILE_1&fileSn=0");
  assertStrict.equal(stripCredentialParams("https://example.test/a?token=x&id=1&Signature=y"), "https://example.test/a?id=1");
  assertStrict.equal(stripCredentialParams("not a url"), null);
});

import { carryForward } from "../src/export-dataset.mjs";
plainTest("a source that failed in this run is carried from the previous snapshot; others are not duplicated", () => {
  const cur = { count: 1, bySource: { gov24: 1 }, terms: {}, announcements: [{ id: "gov24:1", source: "gov24" }] };
  const prev = { generatedAt: "2026-12-21T00:00:00Z", bySource: { gov24: 1, bizinfo: 2 }, announcements: [
    { id: "gov24:old", source: "gov24" }, { id: "bizinfo:1", source: "bizinfo" }, { id: "bizinfo:2", source: "bizinfo" }] };
  const out = carryForward(cur, prev, ["bizinfo", "gov24", "kstartup"]);
  assertStrict.deepEqual(out.bySource, { bizinfo: 2, gov24: 1 });
  assertStrict.deepEqual(out.carriedSources, { bizinfo: "2026-12-21T00:00:00Z" });
  assertStrict.equal(out.count, 3);
  assertStrict.equal(carryForward(cur, null, ["bizinfo"]), cur);
});

import { staleSourceWarnings } from "../src/export-dataset.mjs";
import { test as staleTest } from "node:test";
import staleAssert from "node:assert/strict";

staleTest("carried sources produce one warning annotation each", () => {
  staleAssert.deepEqual(staleSourceWarnings({}), []);
  const [w] = staleSourceWarnings({ bizinfo: "2026-01-01T00:00:00.000Z" });
  staleAssert.match(w, /^::warning title=Stale source::bizinfo .*2026-01-01T00:00:00\.000Z/);
});
