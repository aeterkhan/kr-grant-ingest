// Deterministic condition parsing on synthetic notice text (no network, no LLM).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractGrantFields } from "../src/extract-fields.mjs";
import { amountUnitOf, createGates, parseApplicantTypes, parseBusinessAge } from "../src/lib/conditions.mjs";
import { INDUSTRY_CODES, industryCodes, mappingReport } from "../src/lib/industry-taxonomy.mjs";

const gates = createGates();

describe("region", () => {
  it("restrictionPlaces finds provinces / cities in 'located in' wording, ignoring preferences", () => {
    assert.deepEqual(gates.restrictionPlaces("부산 지역 소재 중소기업을 대상으로 합니다").sidos, ["부산"]);
    assert.deepEqual(gates.restrictionPlaces("강릉시 소재 소상공인").sidos, ["강원"]);
    assert.deepEqual(gates.restrictionPlaces("서울·경기 소재 창업기업").sidos.sort(), ["경기", "서울"]);
    assert.deepEqual(gates.restrictionPlaces("부산 소재 기업 우대").sidos, [], "preference wording is not a restriction");
    assert.deepEqual(gates.restrictionPlaces("전국 모든 기업").sidos, []);
  });
  it("placesIn maps aliases and city names to provinces", () => {
    assert.deepEqual(gates.placesIn("충청북도 청주시").sidos.sort(), ["충북"]);
    assert.ok(gates.placesIn("수도권").sidos.includes("경기"));
  });
});

describe("pre-startup eligibility and business age", () => {
  it("allowsPreStartup is true for explicit wording and false when the next words deny it", () => {
    assert.equal(gates.allowsPreStartup("지원대상: 예비창업자 및 초기창업기업"), true);
    assert.equal(gates.allowsPreStartup("예비창업자는 신청할 수 없음"), false);
    assert.equal(gates.allowsPreStartup("중소기업"), false);
  });
  it("parseBusinessAge reads 'within / at least N years'", () => {
    assert.deepEqual(parseBusinessAge("창업 7년 이내 기업"), { years: 7, relation: "within", quote: "창업 7년 이내" });
    assert.equal(parseBusinessAge("업력 3년 미만").exclusive, true);
    assert.equal(parseBusinessAge("업력 10년 이상").relation, "at-least");
    assert.equal(parseBusinessAge("누구나"), null);
  });
  it("parseApplicantTypes maps the target clause to codes", () => {
    assert.deepEqual(parseApplicantTypes("예비창업자 및 소상공인, 중소기업"), ["pre-founder", "sme", "small-business-owner"]);
    assert.deepEqual(parseApplicantTypes(""), []);
  });
});

describe("extractGrantFields on a synthetic notice", () => {
  const NOTICE = `2026년 창업기업 지원사업 모집공고
□ 지원대상: 부산 지역 소재 창업 7년 이내 중소기업 (예비창업자 제외)
□ 지원내용: 기업당 최대 3,000만원, 자부담 20%
□ 접수기간: 2026. 7월 1일 ~ 7월 15일
□ 제출서류: 사업계획서, 사업자등록증, 국세 완납증명
□ 지원 제외 대상: 국세 체납 기업, 휴업·폐업 기업
`;
  const f = extractGrantFields(NOTICE, "synthetic");

  it("extracts amount, unit, period, region, applicant rule and business age", () => {
    assert.equal(f.amount, 3000);
    assert.equal(f.amountUnit, "per-company");
    assert.equal(f.selfRatio, 0.2);
    assert.equal(f.periodStart, "2026-07-01");
    assert.equal(f.deadline, "2026-07-15");
    assert.equal(f.regionRule, "hard");
    assert.equal(f.requiresBusinessRegistration, true);
    assert.equal(f.businessAge.years, 7);
    assert.deepEqual(f.guide.exclusions.includes("국세·지방세 체납"), true);
  });
  it("carries no product-specific obligation breakdown field", () => {
    assert.equal("ob" in f, false);
  });
  it("an integrated notice does not attach one sub-program's amount to the parent", () => {
    const g = extractGrantFields(NOTICE, "synthetic", { title: "2026년 통합 모집 공고", summary: "" });
    assert.equal(g.amount, null);
    assert.equal(g.deadline, null);
  });
});

describe("amountUnitOf", () => {
  it("per company vs per consortium vs unknown", () => {
    assert.equal(amountUnitOf("기업당 최대 500만원", 500), "per-company");
    assert.equal(amountUnitOf("컨소시엄당 최대 5억원", 50000), "per-consortium");
    assert.equal(amountUnitOf("총 사업비 5억원", 50000), null);
  });
});

describe("industry taxonomy", () => {
  it("maps synonyms onto standard codes and reports coverage", () => {
    assert.deepEqual(industryCodes("AI 기반 SW 기업").sort(), ["ai", "software"]);
    assert.ok(INDUSTRY_CODES.length >= 20);
    assert.ok(!INDUSTRY_CODES.some((c) => /sleep/i.test(c.code)), "generic taxonomy only");
    const r = mappingReport(["제조기업", "식품", "정체불명"]);
    assert.equal(r.mapped, 2);
    assert.deepEqual(r.unmapped, ["정체불명"]);
  });
});
