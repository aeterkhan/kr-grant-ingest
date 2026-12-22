# Sources

Terms below were checked by the maintainer on 2026-12-17 against the pages named in each entry. They change.
**Re-check them yourself before relying on this summary or redistributing data.** `NOTICE` carries the short version.

"API" sources are official APIs: robots.txt does not apply to them. Every other request (site endpoints, feeds, detail
pages, attachment downloads) honours robots.txt, uses the project User-Agent and waits between requests.

User-Agent: `kr-grant-ingest/0.1 (+https://github.com/aeterkhan/kr-grant-ingest)`

| Slug | Source | Kind | Endpoint | Key | Enabled by default | Terms |
|---|---|---|---|---|---|---|
| `bizinfo` | bizinfo (기업마당) support programs | API | `https://www.bizinfo.go.kr/uss/rss/bizinfoApi.do` | `BIZINFO_CRTFC_KEY` | yes (when the key is set) | non-commercial, see below |
| `bizinfo-event` | bizinfo events / seminars | API | `https://www.bizinfo.go.kr/uss/rss/bizinfoEventApi.do` | `BIZINFO_EVENT_KEY` | yes (when the key is set) | non-commercial, see below |
| `kstartup` | K-Startup, data.go.kr 15125364 | API | `https://apis.data.go.kr/B552735/kisedKstartupService02/getAnnouncementInformation02` (+ `getBusinessInformation01`) | `DATA_GO_KR_SERVICE_KEY` | yes (when the key is set) | 이용허락범위 제한 없음 |
| `gov24` | Subsidy24 (보조금24), data.go.kr 15113968 | API | `https://api.odcloud.kr/api/gov24/v3/serviceList` | `DATA_GO_KR_SERVICE_KEY` | yes (when the key is set) | 이용허락범위 제한 없음 |
| `mss24` | SMEs24 (중소벤처24), data.go.kr 15113191 | API (LINK type) | **your endpoint** from the provider's guide, `MSS24_ENDPOINT` | `DATA_GO_KR_SERVICE_KEY` | yes (only when `MSS24_ENDPOINT` is set) | 이용허락범위 제한 없음 |
| `ccei` | CCEI integrated board (19 Creative Economy Innovation Centers) | site endpoint | `POST https://ccei.creativekorea.or.kr/service/business_list.json` | none | yes | not verified |
| `kocca` | KOCCA support programs RSS | site feed | `https://www.kocca.kr/xml/rss/rss_pims.xml` | none | yes | not verified |
| `s2bridge` | S2Bridge programs | site backend | `https://api.s2bridge.com/api/v1/programs` | none | **no (opt-in)** | not verified |
| `startuprecipe` | StartupRecipe announcements | site feed + pages | `https://www.startuprecipe.co.kr/announcement/feed` | none | **no (opt-in)** | not verified |

## Terms

**data.go.kr datasets (15125364, 15113968, 15113191).** The dataset pages list the licence scope as
"이용허락범위 제한 없음" (no restriction on the licence scope) and free of charge. Records carry
`"terms": "data.go.kr: 이용허락범위 제한 없음"`. The portal's general policy still warns that third-party rights may be
contained in the data (this matters most for attachments, see below).

**bizinfo (기업마당).** The API pages carry no licence marking. The membership terms, Article 12 (2), state:
"사전 승낙 없이 서비스를 이용하여 어떠한 영리행위도 할 수 없습니다" (no profit-making activity using the service without prior consent).
Records carry `"terms": "bizinfo: non-commercial use only"`. If you want to use bizinfo-derived data commercially, ask the
operator first. The exported dataset keeps this marker on every record so it travels with the data.

**Attachments (HWP / HWPX / PDF / images).** No source marks a copyright licence for them. They are published by the
issuing agencies, which hold the copyright. This project links to them and parses them locally; it does not redistribute the
files or their text.

**CCEI, KOCCA.** Public pages / feeds. No licence or API terms were verified. They are enabled by default for
local use, but the daily dataset workflow does not publish them (`KRGI_SOURCES` in
`.github/workflows/daily-dataset.yml`) until their terms are reviewed. Their records carry `"terms": "unverified: ..."`.

## Opt-in sources

`s2bridge` calls the JSON backend of the S2Bridge web app, which is not a published public API, and `startuprecipe`
republishes curated third-party announcements of a private media site. Both are disabled. To enable one, read the site's terms
of use and decide for yourself:

```bash
KRGI_ENABLE_S2BRIDGE=1 node src/ingest.mjs --sources=s2bridge
node src/ingest.mjs --sources=startuprecipe --enable-startuprecipe
```

Their hosts are only added to the download allowlist while enabled (`config/allowed-hosts.json`, section `optIn`). The
adapters and the Python detail-page crawler refuse to run otherwise.

## robots.txt behaviour

`src/lib/robots.mjs` and `python/robots.py` implement the subset of RFC 9309 we need: group selection for our product
token `kr-grant-ingest` (else `*`), longest-match rule, `Allow` wins ties, `*` and `$` wildcards, `Crawl-delay`.
robots.txt is fetched once per host and cached for the run. A 4xx answer means "no restrictions"; a 5xx answer or a network
error is treated as "disallow everything" for that host in this run. A blocked URL is reported as `blocked-robots`
and is not retried.

## Download allowlist and SSRF guard

Attachment downloads (and detail pages) only go to the hosts in `config/allowed-hosts.json`. Before each request the
host is resolved and every address must be public (private, loopback, link-local and cloud-metadata addresses are refused);
the check is repeated at connect time, redirects are followed manually with the same checks (at most 3), and the response
size is capped (80 MB for files, 5 MB for HTML). Only `http` / `https` on ports 80 / 443, no credentials in URLs.
