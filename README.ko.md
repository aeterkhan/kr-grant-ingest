# kr-grant-ingest

[English README](README.md)

공공 API와 공개 사이트에서 정부·창업 지원사업 공고를 수집하고, HWP / HWPX / PDF 첨부(스캔본은 OCR 포함)를 읽어 JSON으로 정규화합니다.

- **수집:** 공식 API(기업마당, data.go.kr의 K-Startup·보조금24·중소벤처24)와 공개 사이트(창조경제혁신센터, 한국콘텐츠진흥원)의 공고 메타데이터.
- **첨부 파싱:** 클라우드 서비스도 LLM도 쓰지 않습니다. HWP/HWPX는 [rhwp](https://github.com/edwardkim/rhwp)(WebAssembly), PDF는 poppler, 스캔·이미지는 macOS Apple Vision 또는 Linux tesseract, DOCX/PPTX/XLSX/ZIP은 Python 표준 라이브러리.
- **조건 추출:** 공고문이 직접 밝힌 조건(지역 제한, 업력, 사업자등록 필요 여부, 예비창업자 허용, 지원 형태, 금액, 접수기간)을 결정론적 정규식으로 뽑습니다.
- **공개 데이터셋 내보내기:** 링크와 구조화 필드(출처 표시 포함). 첨부 본문도, 담당자 개인정보도 들어가지 않습니다.

## 왜 만들었나

한국 지원사업 공고를 구조화한 공개 데이터셋이 없습니다. 공고는 여러 포털에 흩어져 있고, 누가 얼마를 언제까지 신청할 수 있는지 같은
핵심 내용은 대부분 HWP 첨부 안에 있어서 일반 도구로는 읽기 어렵습니다. 이 프로젝트는 그것을 LLM 없이도 질의할 수 있는 JSON으로 바꿉니다.

## 출처

엔드포인트와 약관 원문은 [docs/SOURCES.md](docs/SOURCES.md)를 보세요. 요약:

| 출처 | 종류 | 기본 활성 | 이용 조건 |
|---|---|---|---|
| 기업마당 지원사업 + 행사 | 공식 API(키) | 예(키 있을 때) | **비영리 목적만**(회원약관 제12조 2항) |
| K-Startup (data.go.kr 15125364) | 공식 API(키) | 예(키 있을 때) | 이용허락범위 제한 없음 |
| 보조금24 (data.go.kr 15113968) | 공식 API(키) | 예(키 있을 때) | 이용허락범위 제한 없음 |
| 중소벤처24 (data.go.kr 15113191) | 공식 API, 엔드포인트는 환경변수 | 예(키와 `MSS24_ENDPOINT` 있을 때) | 이용허락범위 제한 없음 |
| 창조경제혁신센터 통합 게시판 | 공개 사이트 엔드포인트 | 예 | 미확인 |
| 한국콘텐츠진흥원 지원사업 RSS | 공개 피드 | 예 | 미확인 |
| S2Bridge | 사이트 백엔드(공개 API 아님) | **아니오(옵트인)** | 미확인, 사이트 약관 확인 필요 |
| 스타트업레시피 | 민간 미디어 피드 | **아니오(옵트인)** | 미확인, 사이트 약관 확인 필요 |

첨부 파일의 저작권은 각 공고 기관에 있습니다. 이 프로젝트는 링크만 제공하고 로컬에서 파싱할 뿐 재배포하지 않습니다. [NOTICE](NOTICE) 참고.

## 빠른 시작

필요한 것: Node.js 20+, Python 3.9+, 첨부 전체 지원을 위한 시스템 패키지.

```bash
# Debian / Ubuntu
sudo apt-get install poppler-utils tesseract-ocr tesseract-ocr-kor
# macOS
brew install poppler tesseract tesseract-lang
```

poppler(GPL)와 tesseract(Apache-2.0)는 외부 프로그램으로 호출하며 저장소에 포함하지 않습니다.

```bash
git clone https://github.com/aeterkhan/kr-grant-ingest && cd kr-grant-ingest
npm ci
pip install -r requirements.txt              # beautifulsoup4 (상세 페이지 수집기에만 필요)
cp .env.example .env                         # .env 에 본인의 API 키를 넣으세요

node src/ingest.mjs                          # 1. 수집   -> data/grants.json
node src/verify-batch.mjs --all --limit=50   # 2. 첨부 파싱 -> data/verified/*.json (LLM 0)
node src/export-dataset.mjs                  # 3. 내보내기 -> dataset/announcements.json
npm test                                     # 오프라인 테스트(node + python)
```

키가 없으면 키가 필요 없는 소스(CCEI, KOCCA)만 돌고, 건너뛴 소스는 이유를 출력합니다.
모든 경로는 작업 디렉터리 기준 상대경로입니다. `--data-dir` / `KRGI_DATA_DIR`(기본 `./data`), `--dataset-dir` / `KRGI_DATASET_DIR`(기본 `./dataset`).

### 환경변수

모두 선택 사항이며 [.env.example](.env.example)에는 빈 자리표시자만 있습니다. 실제 `.env`는 커밋하지 마세요.

| 변수 | 용도 |
|---|---|
| `BIZINFO_CRTFC_KEY`, `BIZINFO_EVENT_KEY` | 기업마당 지원사업 / 행사 API 키 |
| `DATA_GO_KR_SERVICE_KEY` | data.go.kr 키(데이터셋마다 활용신청 필요) |
| `MSS24_ENDPOINT` | 제공기관 가이드의 중소벤처24 엔드포인트(https) |
| `INGEST_COUNT` | 소스별 1회 수집 건수(기본 50) |
| `KRGI_SOURCES` / `--sources=` | 소스 제한: `bizinfo,bizinfo-event,kstartup,gov24,mss24,ccei,kocca` |
| `KRGI_ENABLE_S2BRIDGE`, `KRGI_ENABLE_STARTUPRECIPE` | 꺼져 있는 두 소스를 켭니다(`1`) |
| `KRGI_DATA_DIR`, `KRGI_DATASET_DIR` | 데이터 / 데이터셋 디렉터리 |
| `KRGI_STORE_CONTACTS=0` | 공고 담당자 전화·이메일을 로컬 레코드에 저장하지 않음 |
| `KRGI_NO_VISION=1` | macOS에서도 tesseract 사용 |
| `GEMINI_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `LLM_PROVIDER`, `LLM_MODEL` | 선택 사항인 LLM 단계 **전용** |

## LLM 없는 경로

위 단계는 모두 모델 없이 동작합니다. 수집, 첨부 파싱, OCR, 조건 추출, 데이터셋 내보내기. 이 경로의 코드는 LLM 키를 읽지 않으며,
GitHub Actions 워크플로도 이 경로만 사용합니다.

| 단계 | 명령 | 도구 |
|---|---|---|
| 수집 | `src/ingest.mjs` | 공식 API, 예의 바른 사이트 요청 |
| 텍스트 | `src/verify-batch.mjs` | rhwp(HWP/HWPX), pdftotext, Apple Vision / tesseract, Python 표준 라이브러리(Office, ZIP) |
| 조건 | `src/extract-fields.mjs`(verify-batch가 호출) | `src/lib/conditions.mjs`의 정규식 |
| 섹션·문의처·계보 | `python/parse_sections.py` | 표준 라이브러리 |
| 내보내기 | `src/export-dataset.mjs` | 허용 목록 복사 + 개인정보 제거 |

OCR은 macOS에서는 Apple Vision, 그 외에는 `kor+eng` tesseract입니다. Linux에서는 `tesseract-ocr-kor`가 필요하며, 없으면 `ocr-unavailable`로 보고되고
OCR 테스트는 이유를 밝히며 건너뜁니다.

## 선택: LLM 경로

`src/extract-llm.mjs`는 정규식이 못 푸는 공고를 모델(Gemini, OpenAI, Anthropic)에게 구조화시킬 수 있습니다. **기본은 꺼짐**입니다.
`GEMINI_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` 중 하나가 설정되었거나 `--provider`를 줄 때만 동작합니다.
모델이 내놓은 주장은 공고문에 실제로 있는 인용으로 뒷받침돼야 하며 아니면 버려지고, 이메일·전화번호는 전송 전에 지워집니다.
결과는 별도 `llm` 필드에 저장되고 공개 내보내기에서는 `--include-llm`을 줄 때만 `"extraction": "llm"` 그룹으로 포함됩니다.

```bash
ANTHROPIC_API_KEY=... node src/extract-llm.mjs --limit=20 --dry-run   # 보낼 내용만 보여 주고 호출하지 않음
```

## 데이터셋

[docs/SCHEMA.md](docs/SCHEMA.md)가 `dataset/announcements.json`을 설명합니다. 식별자, 제목, 기관, 분류, 지역, 대상, 종류, 날짜, API가 제공한 요약,
첨부 링크, 출처별 `terms`, 결정론적 조건 필드, 그리고 모든 필드 그룹의 출처 표시(`"extraction": "deterministic" | "llm"`).
원본 payload, 첨부 본문, 이메일, 전화번호, 담당자 이름은 들어가지 않으며 문의처는 기관명만 남깁니다.

일일 워크플로([.github/workflows/daily-dataset.yml](.github/workflows/daily-dataset.yml))가 하루 두 번 데이터셋을 다시 만들어 `data` 브랜치에만 강제 갱신하므로
`main` 히스토리는 깨끗하게 유지됩니다. 저장소 시크릿 `BIZINFO_CRTFC_KEY`, `BIZINFO_EVENT_KEY`, `DATA_GO_KR_SERVICE_KEY`가 필요하고, 없으면 알림만 남기고 정상 종료합니다.

## 책임 있는 수집

- **robots.txt**는 공식 API가 아닌 모든 요청(사이트 엔드포인트, 피드, 상세 페이지, 첨부 다운로드)에서 지킵니다. 호스트당 한 번 받아 캐시하고, 우리 토큰 `kr-grant-ingest`와 `*`의 `Disallow`, `Crawl-delay`를 따릅니다. 막힌 URL은 `blocked-robots`로 건너뜁니다.
- **식별:** 모든 요청에 `User-Agent: kr-grant-ingest/0.1 (+https://github.com/aeterkhan/kr-grant-ingest)`를 보냅니다.
- **속도 제한:** 요청 사이 150~500ms, 사이트가 요구하면 더 길게.
- **SSRF 방어:** `config/allowed-hosts.json`의 호스트에서만 내려받고, 공인 주소만 허용하며, 리다이렉트와 크기를 제한합니다.
- **옵트인 소스:** 약관이 불분명한 소스는 기본이 꺼져 있습니다.
- **개인정보:** 공고 담당자 개인정보는 내보내지 않으며 `KRGI_STORE_CONTACTS=0`이면 로컬에도 저장하지 않습니다.

[docs/SOURCES.md](docs/SOURCES.md)의 약관을 지키세요. 특히 기업마당에서 온 데이터는 비영리 목적으로만 쓸 수 있습니다.

## 한계

- 결정론적 파싱은 흔한 표현만 다룹니다. 특이한 공고는 틀린 값 대신 필드를 비워 둡니다. 필드가 없다는 것은 "명시되지 않았거나 인식하지 못함"이지 "아니다"가 아닙니다.
- HWP 파싱은 rhwp에 의존합니다. 암호화·손상 파일은 추측하지 않고 보고합니다.
- OCR 품질은 스캔 상태에 달렸습니다. 이미지 속 표는 텍스트 줄로 읽힙니다.
- 일부 API 필드 매핑(중소벤처24, K-Startup 상세)은 어느 시점의 실제 응답에 맞춰 작성되어 제공기관이 스키마를 바꾸면 보정이 필요할 수 있습니다.
- 출처 약관은 바뀔 수 있습니다. 이 저장소의 약관 정보는 2026-12-17 기준 스냅샷이며 법률 자문이 아닙니다.
- 선택 단계의 Anthropic / OpenAI / Gemini 요청 형식은 기존 코드를 그대로 옮긴 것이며 오프라인 테스트에서 실행되지 않습니다.
- 한국어 공고만 지원합니다. 키워드와 정규식이 한국어입니다.

## 라이선스

코드: [MIT](LICENSE). 수집한 데이터는 각 출처의 약관을 따릅니다. [NOTICE](NOTICE), [docs/SOURCES.md](docs/SOURCES.md) 참고. 기여 방법: [CONTRIBUTING.md](CONTRIBUTING.md).
