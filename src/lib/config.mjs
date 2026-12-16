// Shared configuration: user agent, CLI/env helpers and data directory layout.
// No absolute paths anywhere: everything is relative to the working directory unless configured.

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export const PRODUCT = "kr-grant-ingest";
export const USER_AGENT = "kr-grant-ingest/0.1 (+https://github.com/aeterkhan/kr-grant-ingest)";
export const UA = { "User-Agent": USER_AGENT };
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** `--name=value` -> value (undefined when absent). */
export const argValue = (argv, name) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

/**
 * Load KEY=VALUE lines from a local .env file into process.env. Variables that are already set win,
 * so shell / CI environment always overrides the file. Missing file is fine.
 */
export function loadDotEnv(file = ".env", env = process.env) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*([\w.]+)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in env)) env[m[1]] = m[2].replace(/^["']|["']$/g, "").trim();
  }
}

/**
 * Directory layout. Base directory: `--data-dir=` flag, else KRGI_DATA_DIR, else ./data.
 *   <data>/grants.json   collected announcement metadata
 *   <data>/cache/        downloaded attachments (never exported)
 *   <data>/extracted/    full attachment text (never exported)
 *   <data>/verified/     per-announcement parsed fields
 * Dataset output: `--dataset-dir=` flag, else KRGI_DATASET_DIR, else ./dataset.
 */
export function resolvePaths({ argv = process.argv.slice(2), env = process.env } = {}) {
  const dataDir = resolve(argValue(argv, "data-dir") || env.KRGI_DATA_DIR || "data");
  return {
    dataDir,
    grants: argValue(argv, "grants") || `${dataDir}/grants.json`,
    cache: `${dataDir}/cache`,
    extracted: `${dataDir}/extracted`,
    verified: `${dataDir}/verified`,
    datasetDir: resolve(argValue(argv, "dataset-dir") || env.KRGI_DATASET_DIR || "dataset"),
  };
}

/** Source slugs, in default collection order. */
export const SOURCES = {
  bizinfo: { label: "bizinfo (support programs)", optIn: false },
  "bizinfo-event": { label: "bizinfo (events)", optIn: false },
  kstartup: { label: "K-Startup (data.go.kr 15125364)", optIn: false },
  gov24: { label: "Subsidy24 (data.go.kr 15113968)", optIn: false },
  mss24: { label: "SMEs24 (data.go.kr 15113191)", optIn: false },
  ccei: { label: "CCEI", optIn: false },
  kocca: { label: "KOCCA", optIn: false },
  s2bridge: { label: "S2Bridge", optIn: true },
  startuprecipe: { label: "StartupRecipe", optIn: true },
};

/** Comma list from `--sources=` or KRGI_SOURCES, else null (= all enabled-by-default sources). */
export function selectedSources({ argv = process.argv.slice(2), env = process.env } = {}) {
  const raw = argValue(argv, "sources") ?? env.KRGI_SOURCES;
  if (!raw) return null;
  const list = String(raw).split(",").map((s) => s.trim()).filter(Boolean);
  const unknown = list.filter((s) => !(s in SOURCES));
  if (unknown.length) throw new Error(`unknown source(s): ${unknown.join(", ")}`);
  return list;
}

/** Opt-in sources need an explicit flag or env var because their site terms must be checked by the user. */
export function optInEnabled(slug, { argv = process.argv.slice(2), env = process.env } = {}) {
  const envName = `KRGI_ENABLE_${slug.toUpperCase().replace(/-/g, "_")}`;
  return argv.includes(`--enable-${slug}`) || env[envName] === "1";
}
