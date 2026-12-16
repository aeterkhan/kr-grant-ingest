// CLI-level guard checks that need no network: blocked downloads, source gating and an empty collection run.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const src = (name) => fileURLToPath(new URL(`../src/${name}`, import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "krgi-cli-test-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
const cleanEnv = { PATH: process.env.PATH, HOME: tmp };

describe("verify-batch refuses unsafe attachment URLs before any request", () => {
  it("off-allowlist hosts, metadata / loopback addresses and file URLs end as blocked", () => {
    const data = join(tmp, "data");
    mkdirSync(data, { recursive: true });
    const urls = ["https://evil.example.com/notice.hwp", "http://169.254.169.254/latest/notice.pdf", "http://127.0.0.1:8080/notice.pdf", "file:///etc/passwd", "https://www.bizinfo.go.kr.evil.example.com/notice.pdf"];
    const grants = urls.map((url, i) => ({ id: `bizinfo:SSRF_${i}`, source: "bizinfo", title: `synthetic ${i}`, attachments: [{ name: `notice${i}${url.endsWith(".pdf") ? ".pdf" : ".hwp"}`, url }] }));
    writeFileSync(join(data, "grants.json"), JSON.stringify({ grants }));
    const log = join(tmp, "log.json");
    execFileSync("node", [src("verify-batch.mjs"), "--all", `--data-dir=${data}`, `--log=${log}`], { env: cleanEnv, stdio: "pipe" });
    const results = JSON.parse(readFileSync(log, "utf8"));
    assert.equal(results.length, urls.length);
    assert.ok(results.every((r) => r.ok === false && r.code === "blocked"), JSON.stringify(results));
    assert.equal(existsSync(join(data, "cache")), false, "nothing was downloaded");
  });
});

describe("ingest CLI", () => {
  it("a run without keys still ends cleanly and says why sources were skipped", () => {
    const data = join(tmp, "ingest-data");
    const out = execFileSync("node", [src("ingest.mjs"), "--sources=bizinfo,kstartup", `--data-dir=${data}`], { env: cleanEnv, cwd: tmp }).toString();
    assert.match(out, /skipped bizinfo: BIZINFO_CRTFC_KEY not set/);
    assert.match(out, /skipped kstartup: DATA_GO_KR_SERVICE_KEY not set/);
    assert.equal(JSON.parse(readFileSync(join(data, "grants.json"), "utf8")).count, 0);
  });
  it("an opt-in source named explicitly but not enabled is reported, not run", () => {
    const out = execFileSync("node", [src("ingest.mjs"), "--sources=s2bridge", `--data-dir=${join(tmp, "d2")}`], { env: cleanEnv, cwd: tmp }).toString();
    assert.match(out, /skipped s2bridge: opt-in source/);
  });
});
