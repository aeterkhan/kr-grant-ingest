// Collector logic that needs no network: normalisers, dedup, source planning and the opt-in gates.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { dedup, dedupCrossSource, normalizeBizinfo, normalizeBizinfoEvent, normalizeGov24, normalizeKStartup, planSources, splitRange } from "../src/ingest.mjs";
import { SOURCES, USER_AGENT, optInEnabled, selectedSources } from "../src/lib/config.mjs";
import { normalize as normalizeCcei } from "../src/sources/ccei.mjs";
import { normalize as normalizeKocca } from "../src/sources/kocca.mjs";
import { fetchS2Bridge } from "../src/sources/s2bridge.mjs";
import { fetchStartupRecipe } from "../src/sources/startuprecipe.mjs";

describe("user agent", () => {
  it("is the project UA with the repository URL", () => {
    assert.equal(USER_AGENT, "kr-grant-ingest/0.1 (+https://github.com/aeterkhan/kr-grant-ingest)");
  });
});

describe("normalisers", () => {
  it("bizinfo: deadline comes from the 'start ~ end' string; attachments from the file fields", () => {
    const g = normalizeBizinfo({ pblancId: "P1", pblancNm: "시험 공고", reqstBeginEndDe: "20260601 ~ 20260630", excInsttNm: "시험기관", jrsdInsttNm: "부산", printFileNm: "공고.hwp", printFlpthNm: "https://www.bizinfo.go.kr/f/1", bsnsSumryCn: "<p>요약&nbsp;내용</p>" });
    assert.equal(g.id, "bizinfo:P1");
    assert.equal(g.source, "bizinfo");
    assert.equal(g.kind, "program");
    assert.equal(g.deadline, "2026-06-30");
    assert.equal(g.summary, "요약 내용");
    assert.deepEqual(g.attachments, [{ name: "공고.hwp", url: "https://www.bizinfo.go.kr/f/1" }]);
  });
  it("bizinfo event / kstartup / gov24 / ccei / kocca map to slug sources and kinds", () => {
    assert.equal(normalizeBizinfoEvent({ eventInfoId: "E1", nttNm: "세미나", bizinfoUrl: "/x" }).kind, "event");
    assert.equal(normalizeBizinfoEvent({ eventInfoId: "E1", bizinfoUrl: "/x" }).sourceUrl, "https://www.bizinfo.go.kr/x");
    assert.equal(normalizeKStartup({ pbanc_sn: 7, biz_pbanc_nm: "K" }).id, "kstartup:7");
    assert.equal(normalizeGov24({ "서비스ID": "S1", "서비스명": "G", "신청기한": "상시" }).deadline, null);
    assert.equal(normalizeCcei({ SEQ: 5, PROGRAM_TITLE: "C", CD_NM2: "부산", C_EDATE: "2026-07-01" }).source, "ccei");
    assert.equal(normalizeKocca("<title>K</title><link>https://www.kocca.kr/a/1</link><description>~ 2026.07.12</description>").deadline, "2026-07-12");
  });
  it("splitRange completes one-sided ranges", () => {
    assert.deepEqual(splitRange("20260601"), ["2026-06-01", "2026-06-01"]);
    assert.deepEqual(splitRange(null), [null, null]);
  });
});

describe("dedup", () => {
  it("exact ids, then title+deadline across sources preferring the one with attachments", () => {
    const a = { id: "a:1", title: "동일한 사업 공고 제목입니다", deadline: "2026-07-01", attachments: [] };
    const b = { id: "b:1", title: "동일한 사업 공고 제목입니다", deadline: "2026-07-01", attachments: [{ name: "x", url: "y" }] };
    assert.equal(dedup([a, a]).length, 1);
    assert.deepEqual(dedupCrossSource([a, b]).map((g) => g.id), ["b:1"]);
    const open = { id: "c:1", title: "동일한 사업 공고 제목입니다", deadline: null, attachments: [] };
    assert.equal(dedupCrossSource([open, { ...open, id: "c:2" }]).length, 2, "open-ended announcements are never merged");
  });
});

describe("source planning", () => {
  it("without keys only the key-less default sources run; opt-in sources are absent", () => {
    const { run } = planSources({}, []);
    assert.deepEqual(run.map(([slug]) => slug), ["ccei", "kocca"]);
  });
  it("keys enable their sources; mss24 also needs its endpoint", () => {
    const base = { BIZINFO_CRTFC_KEY: "x", BIZINFO_EVENT_KEY: "x", DATA_GO_KR_SERVICE_KEY: "x" };
    assert.deepEqual(planSources(base, []).run.map(([s]) => s), ["bizinfo", "bizinfo-event", "kstartup", "gov24", "ccei", "kocca"]);
    assert.ok(planSources({ ...base, MSS24_ENDPOINT: "https://example.test/api" }, []).run.some(([s]) => s === "mss24"));
  });
  it("opt-in sources need the env var or the flag", () => {
    assert.equal(optInEnabled("s2bridge", { argv: [], env: {} }), false);
    assert.equal(optInEnabled("s2bridge", { argv: [], env: { KRGI_ENABLE_S2BRIDGE: "1" } }), true);
    assert.equal(optInEnabled("startuprecipe", { argv: ["--enable-startuprecipe"], env: {} }), true);
    assert.ok(planSources({ KRGI_ENABLE_S2BRIDGE: "1" }, []).run.some(([s]) => s === "s2bridge"));
    assert.ok(!planSources({}, []).run.some(([s]) => s === "s2bridge"));
  });
  it("the adapters themselves refuse to run when not enabled", async () => {
    await assert.rejects(() => fetchS2Bridge(5, { argv: [], env: {} }), /disabled by default/);
    await assert.rejects(() => fetchStartupRecipe({ argv: [], env: {} }), /disabled by default/);
  });
  it("--sources filters, unknown slugs are rejected, only s2bridge and startuprecipe are opt-in", () => {
    assert.deepEqual(selectedSources({ argv: ["--sources=bizinfo, kstartup"], env: {} }), ["bizinfo", "kstartup"]);
    assert.throws(() => selectedSources({ argv: ["--sources=nope"], env: {} }), /unknown source/);
    assert.deepEqual(Object.entries(SOURCES).filter(([, v]) => v.optIn).map(([k]) => k), ["s2bridge", "startuprecipe"]);
  });
});

import { normalizeKStartup as normKs } from "../src/ingest.mjs";
import { test as ksTest } from "node:test";
import ksAssert from "node:assert/strict";

ksTest("K-Startup getBusinessInformation02 program rows get a title, target and summary", () => {
  const g = normKs({ biz_yr: "2026", supt_biz_titl_nm: "예비창업패키지", biz_supt_trgt_info: "<p>예비창업자</p>", supt_biz_intrd_info: "사업화 자금 지원", detl_pg_url: "https://www.k-startup.go.kr/x", biz_category_cd: "cmrczn_Tab1" });
  ksAssert.match(g.id, /^kstartup:biz:2026:[0-9a-f]{12}$/);
  ksAssert.equal(g.title, "예비창업패키지");
  ksAssert.equal(g.target, "예비창업자");
  ksAssert.equal(g.summary, "사업화 자금 지원");
  ksAssert.equal(g.kind, "program");
});

ksTest("K-Startup program rows get a scheme on their link", () => {
  const row = { biz_yr: "2026", supt_biz_titl_nm: "P" };
  ksAssert.equal(normKs({ ...row, detl_pg_url: "www.k-startup.go.kr/a?id=1" }).sourceUrl, "https://www.k-startup.go.kr/a?id=1");
  ksAssert.equal(normKs({ ...row, detl_pg_url: "http://example.org/a" }).sourceUrl, "http://example.org/a");
  ksAssert.equal(normKs({ ...row, detl_pg_url: " " }).sourceUrl, null);
});

ksTest("K-Startup program rows do not publish the internal category code", () => {
  const g = normKs({ biz_yr: "2026", supt_biz_titl_nm: "P", biz_category_cd: "cmrczn_Tab3" });
  ksAssert.equal(g.category, null);
  ksAssert.equal(g.raw.biz_category_cd, "cmrczn_Tab3");
});

ksTest("K-Startup program row ids stay distinct after safeId()", async () => {
  const { safeId } = await import("../src/verified-store.mjs");
  const link = (n) => `www.k-startup.go.kr/web/contents/webGLOBAL.do?id=${n}&page=1`;
  const a = normKs({ biz_yr: "2026", supt_biz_titl_nm: "가나다", detl_pg_url: link(101) });
  const b = normKs({ biz_yr: "2026", supt_biz_titl_nm: "라마바", detl_pg_url: link(102) });
  ksAssert.equal(a.id, "kstartup:biz:2026:101");
  ksAssert.notEqual(safeId(a.id), safeId(b.id));
  const c = normKs({ biz_yr: "2026", supt_biz_titl_nm: "가나다" });
  const d = normKs({ biz_yr: "2026", supt_biz_titl_nm: "라마바" });
  ksAssert.notEqual(safeId(c.id), safeId(d.id));
});
