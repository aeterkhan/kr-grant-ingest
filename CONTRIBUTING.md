# Contributing

Thanks for helping. This project collects public announcements, so a few rules matter more than usual.

## Ground rules

- **Never commit data or secrets.** `data/`, `dataset/`, `.env` and caches are git-ignored. Do not paste real API keys, real contact persons or downloaded attachments into issues, tests or fixtures.
- **Tests use synthetic data only.** Names, phone numbers and e-mail addresses in tests must be invented (`example.test`, `홍길동`, `010-1234-5678`).
- **No network in tests.** Inject `fetch`, DNS and transports; see `tests/robots.test.mjs` and `tests/ssrf.test.mjs`.
- **Be a polite crawler.** HTML crawlers must go through `politeFetch` (robots.txt, rate limit, our User-Agent). Official API endpoints are exempt from robots.txt. Downloads go through `guardedFetch` and the host allowlist in `config/allowed-hosts.json`.
- **New sources** need: an adapter in `src/sources/`, an entry in `docs/SOURCES.md` with the terms quoted, a `terms` mapping in `src/export-dataset.mjs`, and offline tests. Sources whose terms are unclear must be opt-in.
- **Public dataset = allowlist.** If you add an exported field, add it by name in `src/export-dataset.mjs`, document it in `docs/SCHEMA.md` and extend `tests/export-dataset.test.mjs`. Never export raw payloads, attachment text or contact data.

## Development

```bash
npm ci
pip install -r requirements.txt     # beautifulsoup4, for the detail-page crawler tests
npm test                            # node tests + python tests
```

OCR tests need `tesseract` with the Korean language data (`apt install tesseract-ocr tesseract-ocr-kor`) or macOS. They skip with a clear reason otherwise. PDF text needs `poppler-utils`.

Code comments and docs are in English. Korean regexes and keywords that match Korean notice text stay Korean.

## Pull requests

Keep them small, add or update tests, and describe which source or document type the change was verified against (without pasting real contact data).
