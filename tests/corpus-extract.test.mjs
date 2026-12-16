// Unit tests for the attachment text pipeline (no network, no LLM). Run: node --test tests/corpus-extract.test.mjs
// ZIP / Office fixtures are generated at run time with the python3 standard library. The OCR fixtures live in fixtures/.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { failureMeta, isFinalFailure, minimalRecord, pendingIds, readRecord, saveFailure, saveVerifiedRecord } from "../src/verified-store.mjs";
import { candidatesOf, extractText, pickNotice, rankAttachments, sourceLabelOf } from "../src/verify-batch.mjs";

const here = (name) => fileURLToPath(new URL(`../${name}`, import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "krgi-corpus-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const py = (code, ...args) => execFileSync("python3", ["-I", "-c", code, ...args]).toString();
const extract = (file) => JSON.parse(execFileSync("python3", [here("python/ocr_and_extract.py"), file, "--json"]).toString());
const detail = (source, url, html, summary = "") => {
  const file = join(dir, `${Math.random().toString(36).slice(2)}.html`);
  writeFileSync(file, html);
  return JSON.parse(execFileSync("python3", [here("python/fetch_detail_pages.py"), `--source=${source}`, `--url=${url}`, `--html-file=${file}`, `--summary=${summary}`]).toString());
};
const has = (cmd, args) => spawnSync(cmd, args, { stdio: "ignore" }).status === 0;
const hasBs4 = has("python3", ["-c", "import bs4"]);
const hasTesseractKor = has("tesseract", ["--version"]) && spawnSync("tesseract", ["--list-langs"]).stdout?.toString().includes("kor");
const hasOcr = process.platform === "darwin" || hasTesseractKor;
const noOcrReason = "no OCR engine: needs macOS (Apple Vision) or tesseract with the kor language pack (apt install tesseract-ocr tesseract-ocr-kor)";

// Build a zip from a name -> content dict.
const MAKE_ZIP = `
import sys, json, zipfile
with zipfile.ZipFile(sys.argv[1], "w") as z:
    for name, body in json.loads(sys.argv[2]).items():
        z.writestr(name, body)
`;
const makeZip = (name, entries) => { const p = join(dir, name); py(MAKE_ZIP, p, JSON.stringify(entries)); return p; };

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const para = (t) => `<w:p><w:r><w:t>${t}</w:t></w:r></w:p>`;
const docxEntries = (text) => ({
  "word/document.xml": `<w:document ${W}><w:body>${para(text)}<w:tbl><w:tr><w:tc>${para("지원금액")}</w:tc><w:tc>${para("500만원")}</w:tc></w:tr></w:tbl></w:body></w:document>`,
});

describe("ocr_and_extract.py - ZIP", () => {
  it("recovers CP949 Korean file names and prefers the notice over the form", () => {
    const path = join(dir, "cp949.zip");
    // zipfile flags non-ASCII names as UTF-8, so a same-length placeholder is swapped for the CP949 bytes.
    py(`
import sys, io, zipfile
real = ["모집 신청서 양식.hwp", "모집 공고문.hwp"]
buf = io.BytesIO()
marks = []
with zipfile.ZipFile(buf, "w") as z:
    for i, name in enumerate(real):
        raw = name.encode("cp949"); mark = str(i) * len(raw); marks.append((mark.encode(), raw))
        z.writestr(mark, b"dummy")
data = buf.getvalue()
for mark, raw in marks:
    data = data.replace(mark, raw)
open(sys.argv[1], "wb").write(data)
`, path);
    const out = extract(path);
    try {
      assert.equal(out.ok, true);
      assert.equal(out.method, "zip-hwp");
      assert.equal(out.innerName, "모집 공고문.hwp");
      assert.ok(existsSync(out.hwpPath));
      assert.deepEqual(out.entries.sort(), ["모집 공고문.hwp", "모집 신청서 양식.hwp"]);
    } finally {
      if (out.tempDir) rmSync(out.tempDir, { recursive: true, force: true });
    }
  });

  it("reads a DOCX inside a UTF-8 named archive", () => {
    const inner = makeZip("inner.docx", docxEntries(`지원대상은 전국의 창업기업입니다. ${"상세 안내 문장입니다. ".repeat(10)}`));
    const path = join(dir, "utf8.zip");
    py("import sys, zipfile\nwith zipfile.ZipFile(sys.argv[1], 'w') as z: z.write(sys.argv[2], '붙임/2026 모집 공고.docx')", path, inner);
    const out = extract(path);
    assert.equal(out.method, "docx");
    assert.equal(out.innerName, "2026 모집 공고.docx");
    assert.equal(out.extractedViaZip, true);
    assert.match(out.text, /지원대상은 전국의 창업기업/);
  });

  it("does not extract zip-slip entries (../ and absolute paths)", () => {
    const escape = join(dir, "escaped.docx");
    const only = makeZip("slip.zip", { "../escaped.docx": "x", "/abs/공고.pdf": "x", "..\\..\\win.pdf": "x" });
    const out = extract(only);
    assert.equal(out.ok, false);
    assert.equal(out.errorCode, "unsafe");
    assert.equal(existsSync(escape), false);
    const mixed = extract(makeZip("mixed.zip", { "../../evil.pdf": "x", "공고.hwp": "x" }));
    try {
      assert.equal(mixed.rejectedEntries, 1);
      assert.equal(mixed.innerName, "공고.hwp");
    } finally {
      if (mixed.tempDir) rmSync(mixed.tempDir, { recursive: true, force: true });
    }
  });
});

describe("ocr_and_extract.py - Office", () => {
  it("DOCX paragraphs and tables", () => {
    const out = extract(makeZip("a.docx", docxEntries("2026년 창업 지원 공고")));
    assert.equal(out.method, "docx");
    assert.equal(out.text, "2026년 창업 지원 공고\n지원금액 | 500만원");
  });

  it("XLSX sharedStrings, numbers, inlineStr", () => {
    const S = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
    const out = extract(makeZip("a.xlsx", {
      "xl/sharedStrings.xml": `<sst ${S}><si><t>지원대상</t></si><si><r><t>소상</t></r><r><t>공인</t></r><rPh sb="0" eb="1"><t>윗주</t></rPh></si></sst>`,
      "xl/worksheets/sheet1.xml": `<worksheet ${S}><sheetData><row><c t="s"><v>0</v></c><c t="s"><v>1</v></c></row><row><c><v>500</v></c><c t="inlineStr"><is><t>만원</t></is></c></row></sheetData></worksheet>`,
    }));
    assert.equal(out.method, "xlsx");
    assert.equal(out.text, "[Sheet 1]\n지원대상 | 소상공인\n500 | 만원");
  });

  it("PPTX slides are in numeric order", () => {
    const slide = (t) => `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${t}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
    const out = extract(makeZip("a.pptx", { "ppt/slides/slide10.xml": slide("열번째"), "ppt/slides/slide2.xml": slide("두번째") }));
    assert.equal(out.pages, 2);
    assert.equal(out.text, "[Slide 1]\n두번째\n\n[Slide 2]\n열번째");
  });

  it("rejects XML with a DTD and reports broken files as ok:false", () => {
    assert.equal(extract(makeZip("dtd.docx", { "word/document.xml": '<!DOCTYPE x [<!ENTITY a "b">]><x>&a;</x>' })).errorCode, "unsafe");
    const broken = join(dir, "broken.docx");
    writeFileSync(broken, "not a zip");
    assert.equal(extract(broken).errorCode, "corrupt");
  });
});

describe("ocr_and_extract.py - OCR E2E", { skip: !hasOcr && noOcrReason }, () => {
  for (const name of ["ocr-notice.png", "ocr-scanned.pdf"]) {
    it(`reads Korean text from ${name}`, () => {
      const out = extract(here(`fixtures/${name}`));
      assert.equal(out.ok, true, out.error);
      assert.match(out.method, /^ocr-/);
      const packed = out.text.replace(/\s/g, "");
      assert.match(packed, /지원대상/);
      assert.match(packed, /500만원/);
    });
  }

  it("extractText reports the OCR method", async () => {
    const out = await extractText(here("fixtures/ocr-scanned.pdf"), "pdf");
    assert.equal(out.ok, true);
    assert.match(out.method, /^ocr-/);
  });
});

describe("fetch_detail_pages.py - detail HTML", { skip: !hasBs4 && "bs4 is not installed (pip install -r requirements.txt)" }, () => {
  const long = "신청대상: 예비창업자 및 7년 이내 창업기업. 지원내용: 사업화 자금과 멘토링을 지원합니다. ".repeat(10);

  it("CCEI: body, hidden attachments (with names), body images", () => {
    const html = `<header>메뉴</header><div class="brd_viewer"><div class="vw_article"><p><span>${long}</span></p>
      <img src="http://ccei.creativekorea.or.kr/admin/te3/a.png"><img src="https://evil.example.com/b.png"><img src="/crosseditor/images/emoticon/11.gif"></div>
      <div class="vw_download"><a href="/json/common/fileDown.download?uuid=abc"><span class="dwnname">[공고문] 모집 공고.pdf</span></a>
      <a href="https://evil.example.com/x.hwp">외부.hwp</a></div></div><footer>바닥글</footer>`;
    const out = detail("ccei", "https://ccei.creativekorea.or.kr/service/business_view.do?seq=1", html);
    assert.equal(out.meaningful, true);
    assert.doesNotMatch(out.text, /메뉴|바닥글|외부/);
    assert.deepEqual(out.attachments, [{ name: "[공고문] 모집 공고.pdf", url: "https://ccei.creativekorea.or.kr/json/common/fileDown.download?uuid=abc" }]);
    assert.deepEqual(out.images, ["https://ccei.creativekorea.or.kr/admin/te3/a.png"]);
  });

  it("KOCCA: upgrades an http sourceUrl to https and reads only board_cont", () => {
    const html = `<div class="board_view01"><div class="board_cont"><h4>공고 개요</h4><td>ㅇ (공모명) 게임박물관<br/>${long}</td></div><div class="cont_layer_pop"><a href="/about/laws/rule/policy_data.zip">정책자료</a></div></div><div class="contact_us">담당자</div>`;
    const out = detail("kocca", "http://www.kocca.kr/cop/pims/view.do?intcNo=1", html);
    assert.match(out.url, /^https:\/\/www\.kocca\.kr\//);
    assert.match(out.text, /^공고 개요\nㅇ \(공모명\) 게임박물관\n/);
    assert.doesNotMatch(out.text, /담당자|정책자료/);
    assert.deepEqual(out.attachments, []);
  });

  it("startuprecipe: drops the share area and rejects summary-level bodies", () => {
    const html = `<div class="content-inner"><p>${long}</p><div class="sharedaddy">공유하기</div></div><div class="jnews_related_post_container">다른 글</div>`;
    const url = "https://startuprecipe.co.kr/announcement/1";
    const out = detail("startuprecipe", url, html, "짧은 요약");
    assert.equal(out.meaningful, true);
    assert.doesNotMatch(out.text, /공유하기|다른 글/);
    assert.equal(detail("startuprecipe", url, html, long).meaningful, false);
    assert.equal(detail("startuprecipe", url, '<div class="content-inner"><p>짧음</p></div>').meaningful, false);
  });

  it("does not request disallowed protocols, hosts or ports", () => {
    for (const url of ["file:///etc/passwd", "https://127.0.0.1/", "https://ccei.creativekorea.or.kr.evil.com/", "https://user@ccei.creativekorea.or.kr/", "https://ccei.creativekorea.or.kr:8443/"]) {
      const out = JSON.parse(execFileSync("python3", [here("python/fetch_detail_pages.py"), "--source=ccei", `--url=${url}`]).toString());
      assert.equal(out.errorCode, "blocked", url);
    }
  });
});

describe("pickNotice ranking", () => {
  const g = (...names) => ({ attachments: names.map((name, i) => ({ name, url: `https://x/${i}` })) });
  it("notice > non-form > anything; within a tier hwp/pdf > zip > office > image", () => {
    assert.equal(pickNotice(g("모집 포스터.png", "모집 공고.zip", "모집 공고.pdf")).ext, "pdf");
    assert.equal(pickNotice(g("모집 포스터.png", "모집 안내.docx", "모집 공고.zip")).ext, "zip");
    assert.equal(pickNotice(g("참가 신청서.hwp", "모집 포스터.jpg")).ext, "jpg");
    assert.equal(pickNotice(g("현장사진.png", "일정.xlsx")).ext, "xlsx");
    assert.equal(pickNotice(g("참가 신청서.hwp")).ext, "hwp");
    assert.equal(pickNotice(g("모집공고 및 신청서 양식.hwpx", "모집 포스터.png")).ext, "hwpx");
    assert.equal(pickNotice(g("(업체명) 상품기술서.xlsx", "동반성장몰.png")).ext, "png");
    assert.equal(pickNotice(g("설명.txt")), null);
  });
  it("splits @-joined attachments and never uses a form as a fallback candidate", () => {
    const files = [{ name: "신청서.hwp", url: "a", ext: "hwp" }, { name: "공고.pdf", url: "b", ext: "pdf" }];
    assert.deepEqual(candidatesOf(files).map((f) => f.url), ["b"]);
    assert.equal(rankAttachments(files)[0].url, "b");
    assert.equal(pickNotice({ attachments: [{ name: "신청서.hwp@공고.pdf", url: "https://x/1@https://x/2" }] }).url, "https://x/2");
  });
  it("OCR provenance is kept in the evidence label", () => {
    assert.equal(sourceLabelOf("ocr-vision", "png"), "notice PNG OCR");
    assert.equal(sourceLabelOf("zip-hwp", "zip"), "notice ZIP/HWP");
    assert.equal(sourceLabelOf("html", "html"), "detail page");
  });
});

describe("permanent-failure skip guard", () => {
  it("404 / encrypted / empty image / no attachment are final at once, parse failures after 3 attempts, environment problems never", () => {
    assert.equal(failureMeta(null, "http-404").status, "permanent-fail");
    assert.equal(failureMeta(null, "http-410").status, "permanent-fail");
    assert.equal(failureMeta(null, "encrypted").status, "permanent-fail");
    assert.equal(failureMeta(null, "empty").status, "permanent-fail");
    assert.equal(failureMeta(null, "no-attachment").status, "no-attachment");
    assert.equal(failureMeta({ attempts: 1 }, "extract").status, undefined);
    assert.equal(failureMeta({ attempts: 2 }, "extract").status, "permanent-fail");
    for (const code of ["net-fail", "http-500", "http-429", "ocr-unavailable", "no-bs4", "timeout", "error"]) {
      assert.equal(failureMeta({ attempts: 50 }, code).status, undefined, code);
    }
  });

  it("final failures are skipped without --force and real records are never overwritten by a failure", () => {
    const path = (id) => join(dir, `${id}.json`);
    writeFileSync(path("llm"), JSON.stringify({ ...minimalRecord("llm"), llm: { model: "haiku" } }));
    saveFailure(path("gone"), "gone", "http-404", "");
    saveFailure(path("retry"), "retry", "net-fail", "");
    saveFailure(path("llm"), "llm", "encrypted", "");
    saveVerifiedRecord(path("done"), { id: "done", verifiedFrom: "a.pdf", fields: { verified: true }, method: "pdftotext" });
    saveFailure(path("done"), "done", "http-404", "");
    assert.equal(readRecord(path("llm")).llm.model, "haiku");
    assert.equal(isFinalFailure(readRecord(path("gone"))), true);
    assert.equal(readRecord(path("done")).extractMeta.status, "ok");
    const ids = ["gone", "retry", "llm", "done", "new"];
    const read = (id) => readRecord(path(id));
    assert.deepEqual(pendingIds(ids, { read }), { ids: ["retry", "done", "new"], verified: 0, final: 2 });
    assert.deepEqual(pendingIds(ids, { read, skipVerified: true }), { ids: ["retry", "new"], verified: 1, final: 2 });
    assert.deepEqual(pendingIds(ids, { read, force: true, skipVerified: true }).ids, ids);
  });

  it("an OCR save keeps its provenance mark and continues the attempt count", () => {
    const path = join(dir, "ocr.json");
    saveFailure(path, "ocr", "net-fail", "");
    const out = saveVerifiedRecord(path, { id: "ocr", verifiedFrom: "포스터.png", fields: { verified: false }, method: "ocr-vision" });
    assert.equal(out.verifiedFrom, "ocr:포스터.png");
    assert.equal(out.extractMethod, "ocr");
    assert.deepEqual([out.extractMeta.status, out.extractMeta.attempts], ["ocr", 2]);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).extractMethod, "ocr");
  });
});
