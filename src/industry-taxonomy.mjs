#!/usr/bin/env node
// Industry taxonomy report: how well do LLM-extracted `targetIndustries` strings map onto the standard codes?
// Zero LLM tokens, no file changes. The taxonomy itself lives in ./lib/industry-taxonomy.mjs.
//
//   node src/industry-taxonomy.mjs [--data-dir=./data] [--dir=<verified dir>] [--json]

import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { argValue, resolvePaths } from "./lib/config.mjs";
import { INDUSTRY_CODES, mappingReport } from "./lib/industry-taxonomy.mjs";

export * from "./lib/industry-taxonomy.mjs";

/** All `llm.targetIndustries` strings of the verified records in a directory. */
export function collectTargetIndustries(dir) {
  const values = [];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".json")) continue;
    try {
      values.push(...(JSON.parse(readFileSync(`${dir}/${file}`, "utf8")).llm?.targetIndustries ?? []));
    } catch { /* ignore damaged files */ }
  }
  return values;
}

function main() {
  const argv = process.argv.slice(2);
  const dir = argValue(argv, "dir") || resolvePaths({ argv }).verified;
  const values = collectTargetIndustries(dir);
  const report = { codes: INDUSTRY_CODES.length, occurrences: values.length, ...mappingReport(values) };
  if (argv.includes("--json")) return console.log(JSON.stringify(report, null, 2));
  console.log(`standard industry codes ${report.codes} | targetIndustries occurrences ${report.occurrences} | unique ${report.unique}`);
  console.log(`mapped ${report.mapped}/${report.unique} (${report.mappedPct}%)`);
  for (const { code, label } of INDUSTRY_CODES) console.log(`  ${code} (${label}): ${report.byCode[code] ?? 0}`);
  console.log(`unmapped ${report.unmapped.length}:`);
  for (const value of report.unmapped) console.log(`  - ${value}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
