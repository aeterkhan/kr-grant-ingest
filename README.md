# kr-grant-ingest

[한국어 README](README.ko.md)

Collect Korean government and startup-support program announcements from public APIs and sites, parse their
HWP / HWPX / PDF attachments (including OCR for scanned files), and normalize everything to JSON.

- **Collect** metadata from official APIs (bizinfo, data.go.kr: K-Startup, Subsidy24, SMEs24) and a few public sites (CCEI, KOCCA).
- **Parse** attachments with no cloud service and no LLM: HWP / HWPX via [rhwp](https://github.com/edwardkim/rhwp) (WebAssembly), PDF via poppler, scanned files and images via Apple Vision (macOS) or tesseract (Linux), DOCX / PPTX / XLSX / ZIP via the Python standard library.
- **Extract conditions** the notice itself states (region restriction, business age, registered-business requirement, pre-startup eligibility, support form, amount, period) with deterministic regular expressions.
- **Export** a public dataset (links and structured fields, with provenance) that is safe to publish: no attachment text, no contact persons.

## Why

There is no structured open dataset of Korean support-program announcements. Notices are scattered over many portals and
the decisive details (who may apply, how much, until when) sit inside HWP attachments that most tools cannot read.
This project turns that into JSON you can query, and it does so without requiring an LLM.

## Sources

Details, endpoints and quoted terms: [docs/SOURCES.md](docs/SOURCES.md). Short version:

| Source | Kind | Enabled by default | Terms |
|---|---|---|---|
| bizinfo (기업마당) support programs + events | official API (key) | yes, with key | **non-commercial use only** (membership terms Art. 12 (2)) |
| K-Startup (data.go.kr 15125364) | official API (key) | yes, with key | 이용허락범위 제한 없음 |
| Subsidy24 / 보조금24 (data.go.kr 15113968) | official API (key) | yes, with key | 이용허락범위 제한 없음 |
| SMEs24 / 중소벤처24 (data.go.kr 15113191) | official API, endpoint via env | yes, with key and `MSS24_ENDPOINT` | 이용허락범위 제한 없음 |
| CCEI integrated board | public site endpoint | yes | not verified |
| KOCCA support programs RSS | public feed | yes | not verified |
| S2Bridge | site backend, not a public API | **no, opt-in** | not verified, check the site's terms |
| StartupRecipe | private media site feed | **no, opt-in** | not verified, check the site's terms |

Attachments are copyrighted by the issuing agencies. They are linked and parsed locally, never redistributed.
See [NOTICE](NOTICE).

## Quick start

Requirements: Node.js 20+, Python 3.9+, and for full attachment support:

```bash
# Debian / Ubuntu
sudo apt-get install poppler-utils tesseract-ocr tesseract-ocr-kor
# macOS
brew install poppler tesseract tesseract-lang
```

Poppler (GPL) and tesseract (Apache-2.0) are invoked as external programs; they are not bundled.

```bash
git clone https://github.com/aeterkhan/kr-grant-ingest && cd kr-grant-ingest
npm ci
pip install -r requirements.txt              # beautifulsoup4, only for the detail-page crawler
cp .env.example .env                         # then put your own API keys in .env

node src/ingest.mjs                          # 1. collect  -> data/grants.json
node src/verify-batch.mjs --all --limit=50   # 2. parse attachments -> data/verified/*.json (zero LLM)
node src/export-dataset.mjs                  # 3. export   -> dataset/announcements.json
npm test                                     # offline tests (node + python)
```

Without any key only the key-less sources (CCEI, KOCCA) run, and each skipped source says why.
All paths are relative to the working directory: `--data-dir` / `KRGI_DATA_DIR` (default `./data`), `--dataset-dir` / `KRGI_DATASET_DIR` (default `./dataset`).

### Environment variables

All optional, placeholders only in [.env.example](.env.example). Never commit a real `.env`.

| Variable | Purpose |
|---|---|
| `BIZINFO_CRTFC_KEY`, `BIZINFO_EVENT_KEY` | bizinfo support-program / event API keys |
| `DATA_GO_KR_SERVICE_KEY` | data.go.kr key (each dataset needs its own usage application) |
| `MSS24_ENDPOINT` | SMEs24 endpoint from the provider's guide (https) |
| `INGEST_COUNT` | records per source per run (default 50) |
| `KRGI_SOURCES` / `--sources=` | restrict sources: `bizinfo,bizinfo-event,kstartup,gov24,mss24,ccei,kocca` |
| `KRGI_ENABLE_S2BRIDGE`, `KRGI_ENABLE_STARTUPRECIPE` | opt in to the two disabled sources (`1`) |
| `KRGI_DATA_DIR`, `KRGI_DATASET_DIR` | data and dataset directories |
| `KRGI_STORE_CONTACTS=0` | do not store notice contact phones / e-mails in local records |
| `KRGI_NO_VISION=1` | force tesseract on macOS |
| `GEMINI_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `LLM_PROVIDER`, `LLM_MODEL` | **only** for the optional LLM step |

## The zero-LLM path

Everything above runs without any model: collection, attachment parsing, OCR, condition extraction, dataset export.
No code on this path reads an LLM key. The GitHub Actions workflow uses only this path.

| Step | Command | Tools |
|---|---|---|
| collect | `src/ingest.mjs` | official APIs, polite site fetches |
| text | `src/verify-batch.mjs` | rhwp (HWP/HWPX), pdftotext, Apple Vision / tesseract, Python stdlib (Office, ZIP) |
| conditions | `src/extract-fields.mjs` (called by verify-batch) | regular expressions in `src/lib/conditions.mjs` |
| sections / contacts / lineage | `python/parse_sections.py` | standard library |
| export | `src/export-dataset.mjs` | allowlist copy + redaction |

OCR: Apple Vision when running on macOS, otherwise tesseract with `kor+eng`. On Linux you need `tesseract-ocr-kor`; without
it OCR reports `ocr-unavailable` and the OCR tests skip with a clear reason.

## The optional LLM path

`src/extract-llm.mjs` can ask a model (Gemini, OpenAI or Anthropic) to structure notices that the regular expressions
cannot. It is **off by default**: it does nothing unless one of `GEMINI_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` is set
(or `--provider` is passed). Every model claim must be backed by a quote that really occurs in the notice, otherwise the
field is dropped; e-mails and phone numbers are removed before anything is sent. Results are stored in a separate `llm`
field and are excluded from the public export unless you pass `--include-llm`, in which case they form their own group
marked `"extraction": "llm"`.

```bash
ANTHROPIC_API_KEY=... node src/extract-llm.mjs --limit=20 --dry-run   # shows what would be sent, calls nothing
```

## Dataset

[docs/SCHEMA.md](docs/SCHEMA.md) describes `dataset/announcements.json`: identifiers, titles, organisation, category,
region, target, kind, dates, the API-provided summary, attachment links, per-source `terms`, deterministic condition fields,
and a provenance mark (`"extraction": "deterministic" | "llm"`) on every field group. It never contains raw payloads, attachment
text, e-mail addresses, phone numbers or person names; only the organisation name of the contact block is kept.

The daily workflow ([.github/workflows/daily-dataset.yml](.github/workflows/daily-dataset.yml)) rebuilds it twice a day and
force-updates the `data` branch with the dataset only, so the `main` history stays clean. It needs the repository secrets
`BIZINFO_CRTFC_KEY`, `BIZINFO_EVENT_KEY` and `DATA_GO_KR_SERVICE_KEY`; without them it ends successfully with a notice.

## Responsible crawling

- **robots.txt** is honoured for everything that is not an official API (site endpoints, feeds, detail pages, attachment downloads): fetched once per host, `Disallow` for our token `kr-grant-ingest` and for `*`, `Crawl-delay`. A blocked URL is skipped and reported as `blocked-robots`.
- **Identification:** every request sends `User-Agent: kr-grant-ingest/0.1 (+https://github.com/aeterkhan/kr-grant-ingest)`.
- **Rate limits:** 150 to 500 ms between requests, more when the site asks for it.
- **SSRF guard:** downloads only from the hosts in `config/allowed-hosts.json`, public addresses only, redirects and size capped.
- **Opt-in sources:** sources of unclear terms are off by default.
- **Privacy:** contact persons of notices are never exported; set `KRGI_STORE_CONTACTS=0` to not even store them locally.

Respect the terms in [docs/SOURCES.md](docs/SOURCES.md). In particular, bizinfo-derived data is for non-commercial use.

## Limitations

- Deterministic parsing covers common wording only. Unusual notices produce no field rather than a wrong one, so absence means "not stated or not recognised", never "no".
- HWP parsing depends on rhwp; encrypted or damaged files are reported, not guessed.
- OCR quality depends on the scan. Tables in images are read as text lines.
- Several API field mappings (SMEs24, K-Startup detail fields) were written against live responses at one point in time and may need adjustment when the providers change their schema.
- Source terms may change; the terms in this repository are a snapshot (2026-12-17) and not legal advice.
- The optional Anthropic / OpenAI / Gemini request formats were ported as-is and are not exercised by the offline tests.
- Only Korean notices are supported; keywords and regexes are Korean.

## License

Code: [MIT](LICENSE). Data you collect is governed by the terms of its sources, see [NOTICE](NOTICE) and
[docs/SOURCES.md](docs/SOURCES.md). Contributions: [CONTRIBUTING.md](CONTRIBUTING.md).
