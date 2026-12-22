# Dataset schema (v1.0)

`src/export-dataset.mjs` writes `dataset/announcements.json` (and one NDJSON file per source under `dataset/by-source/`).
The daily workflow publishes this directory to the `data` branch.

The export is an **allowlist**: only the fields below exist. Raw API payloads, attachment text, extracted sections, e-mail
addresses, phone numbers, person names and quotes copied from notices are never exported.

## File layout

```jsonc
{
  "schemaVersion": "1.0",
  "generatedAt": "2026-12-17T21:05:11.000Z",   // when the export ran
  "collectedAt": "2026-12-17T21:00:02.000Z",   // when the API data was collected
  "includesLlmFields": false,                   // true only when the exporter ran with --include-llm
  "count": 1234,
  "bySource": { "bizinfo": 900, "kstartup": 334 },
  "carriedSources": { "bizinfo": "2026-12-21T21:30:00Z" }, // optional: sources whose API failed this run, copied from the snapshot of that time
  "terms": { "bizinfo": "bizinfo: non-commercial use only", "kstartup": "data.go.kr: 이용허락범위 제한 없음" },
  "announcements": [ /* records, sorted by id */ ]
}
```

## Record

| Field | Type | Meaning |
|---|---|---|
| `id` | string | `<source>:<source-specific id>`, stable across runs |
| `source` | string | `bizinfo`, `bizinfo-event`, `kstartup`, `gov24`, `mss24`, `ccei`, `kocca` (`s2bridge`, `startuprecipe` only if you enabled them) |
| `sourceUrl` | string \| null | Page of the original announcement |
| `title` | string \| null | Announcement title |
| `org` | string \| null | Executing / publishing organisation |
| `category` | string \| null | Category as published by the source (Korean) |
| `region` | string \| null | Region / jurisdiction as published by the source |
| `target` | string \| null | Target group as published by the source |
| `kind` | `"program"` \| `"event"` | Support program, or event / seminar |
| `postedAt` | `YYYY-MM-DD` \| null | Publication date |
| `deadline` | `YYYY-MM-DD` \| null | Application deadline from the source API (null = open-ended or not stated) |
| `summary` | string \| null | Summary text **provided by the source API**, HTML stripped, contact clauses removed |
| `attachments` | `{ name, url }[]` | Links to the notice and form files. Files are not redistributed. Source-issued download tokens (e.g. `downloadToken`) are stripped, so a link may need to be opened from `sourceUrl` |
| `terms` | string | Usage terms of the record's source (see `docs/SOURCES.md`) |
| `extraction` | `"deterministic"` | Provenance of the fields above: a deterministic field mapping of the source API / feed, no model involved |
| `conditions` | object (optional) | Parsed conditions, see below. Present when an attachment or detail page was parsed |
| `contact` | `{ extraction, org }` (optional) | **Organisation name only** of the notice's contact block |
| `llm` | object (optional) | Model-extracted fields. Only with `--include-llm` |

`terms` values:

- `bizinfo: non-commercial use only` for `bizinfo` and `bizinfo-event`
- `data.go.kr: 이용허락범위 제한 없음` for `kstartup`, `gov24`, `mss24`
- `unverified: ...` for `ccei`, `kocca`, `s2bridge`, `startuprecipe`

## `conditions` (`"extraction": "deterministic"`)

Parsed with regular expressions from the attachment text or detail page. A key is **omitted** when the notice gives no
evidence for it; nothing is guessed and no default is filled in. Values describe what the notice says, nothing more.

| Field | Type | Meaning |
|---|---|---|
| `extraction` | `"deterministic"` | Always |
| `textSource` | string | How the text was obtained: `pdftotext`, `hwp`, `zip-hwp`, `docx`, `xlsx`, `pptx`, `html`, `ocr` |
| `supportAmountKrw` | number | Largest support amount the notice states, in KRW (context aware; revenue, total project cost etc. are ignored) |
| `amountUnit` | `"per-company"` \| `"per-consortium"` | Whom the amount is given to, only when stated |
| `supportForm` | string | `cash-grant`, `cost-reimbursement`, `voucher`, `loan-guarantee`, `in-kind-space`, `event-education` |
| `periodStart`, `periodEnd` | `YYYY-MM-DD` | Application period as written in the notice text |
| `region.rule` | `hard` \| `conditional` \| `soft` \| `none` | `hard` = applicants must be located in the region; `conditional` = allowed if they relocate; `soft` = preference or bonus only; `none` = no restriction |
| `region.sidos` | string[] | Provinces / metropolitan cities named in the restriction (`서울`, `부산`, `경기`, ...) |
| `region.evidence` | string | Short matched phrase (at most 90 characters) |
| `businessRegistrationRequired` | boolean | `true` = a registered business is required, `false` = pre-startup applicants allowed |
| `preStartupAllowed` | `true` | The notice explicitly admits not-yet-registered (예비창업) applicants |
| `businessAge` | `{ years, relation, exclusive? }` | e.g. "founded within 7 years" -> `{ years: 7, relation: "within" }`; `relation` is `within` or `at-least` |
| `applicantTypes` | string[] | `pre-founder`, `sole-proprietor`, `corporation`, `sme`, `small-business-owner`, `startup`, `institution`, found in the eligibility clause |
| `preconditions` | `{ kind, text }[]` | Situational requirements such as a consortium, an existing certification, an export record (Korean `kind` labels) |
| `exclusionTags` | string[] | Fixed-vocabulary tags of exclusion clauses (e.g. tax arrears, closure, duplicate support) |
| `requiredDocTags` | string[] | Fixed-vocabulary tags of required documents (e.g. business plan, certificate of registration) |

Co-funding ratios, obligation / repayment clauses, evaluation scoring tables and bonus-point lists are parsed locally
for convenience but are **not** part of the public schema.

## `llm` (`"extraction": "llm"`, optional)

Only written when the exporter is run with `--include-llm`, and only for announcements that were processed by the
optional LLM step (`src/extract-llm.mjs`). Every value was required to be backed by a quote that occurs in the notice
text (the quote itself is not exported), but model output can still be wrong: treat it as a hint, not as a fact.

`provider`, `model`, `promptVersion`, `extractedAt`, `applicantTypes`, `businessRegistrationRequired`,
`industryExclusive`, `targetIndustries`, `industryCodes`, `supportForm`, `isPerCompanyCashGrant`, `isNonGrantNotice`,
`preconditions` (`kind`, `text`, `hard`), `excludedTargets` (text only).

## Provenance and trust

- `extraction: "deterministic"` groups come from field mapping or regular expressions and can be reproduced from the source.
- `extraction: "llm"` groups come from a model. They are absent unless explicitly requested.
- A missing field means "not stated / not parsed", never "no".

## Example

```json
{
  "id": "bizinfo:PBLN_000000000000001",
  "source": "bizinfo",
  "sourceUrl": "https://www.bizinfo.go.kr/...",
  "title": "2026년 ○○ 창업 지원사업 공고",
  "org": "○○기관",
  "category": "창업",
  "region": "부산",
  "target": "중소기업",
  "kind": "program",
  "postedAt": "2026-06-20",
  "deadline": "2026-07-15",
  "summary": "...",
  "attachments": [{ "name": "공고문.hwp", "url": "https://www.bizinfo.go.kr/cmm/fms/getImageFile.do?atchFileId=..." }],
  "terms": "bizinfo: non-commercial use only",
  "extraction": "deterministic",
  "conditions": {
    "extraction": "deterministic",
    "textSource": "hwp",
    "supportAmountKrw": 30000000,
    "amountUnit": "per-company",
    "periodStart": "2026-07-01",
    "periodEnd": "2026-07-15",
    "region": { "rule": "hard", "sidos": ["부산"], "evidence": "부산 지역 소재 중소기업" },
    "businessRegistrationRequired": true,
    "businessAge": { "years": 7, "relation": "within" },
    "applicantTypes": ["sme"],
    "exclusionTags": ["국세·지방세 체납"]
  },
  "contact": { "extraction": "deterministic", "org": "○○진흥원" }
}
```
