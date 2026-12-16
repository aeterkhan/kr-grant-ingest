#!/usr/bin/env python3
"""Zero-LLM notice parser: section split, contact extraction, notice lineage key (seriesKey). Standard library only.

  python3 python/parse_sections.py <file.md|-> [--title=...] [--source=...] [--json]
  python3 python/parse_sections.py <file.md|-> --prioritize-text [--limit=4500]
  python3 python/parse_sections.py --batch [--grants=data/grants.json]
      [--extracted=data/extracted] [--verified=data/verified] [--today=YYYY-MM-DD] [--stats=<path>] [--dry-run]

--batch adds only the two keys `contact` and `seriesKey` to the verified records of active announcements
that also have a local extracted text (all other keys are left untouched).

Privacy note: `contact` (phones, e-mails, organisation) is a local working field. The public dataset
exporter (src/export-dataset.mjs) never exports phones, e-mails or person names, only the organisation name.
"""

import argparse
import datetime
import html
import json
import os
import re
import sys
from collections import Counter

BUCKETS = ["eligibility", "exclusions", "funding", "evaluation", "documents", "contact", "boilerplate"]
PRIORITY = [("eligibility", 1400), ("exclusions", 1100), ("funding", 1100), ("evaluation", 500)]

# -- Input ---------------------------------------------------
def body_of(text):
    """Strip the extracted-text header (comment and file info) and convert HTML to plain text."""
    text = str(text or "").replace("\r\n", "\n")
    parts = text.split("\n---\n")
    if len(parts) > 1 and (text.startswith("<!-- id:") or "\n- sha256:" in parts[0]):
        text = "\n---\n".join(parts[1:])
    if re.search(r"<(?:!doctype html|html|body|div|table)\b", text[:2000], re.I):
        text = re.sub(r"<(script|style)\b.*?</\1>", " ", text, flags=re.I | re.S)
        text = re.sub(r"</?(?:p|div|br|li|ul|ol|h[1-6]|tr|table|section)\b[^>]*>", "\n", text, flags=re.I)
        text = html.unescape(re.sub(r"<[^>]*>", " ", text))
    return text.strip()


# -- Section split -----------------------------------------------
# Bullet levels: 1 (chapter/section) < 2 (ㅇ ○) < 3 (- ·  ※). A section ends only when a heading of the same or a higher level appears.
MARKERS = [
    (1, r"(?:[ⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩ]\s*[.)]?|[□■▣◆◇▶▷❑❍◈●]|【)"),
    (1, r"(?:\d{1,2}\s*[.)](?!\d)|\d{1,2}(?=\s+[가-힣]))"),
    (2, r"(?:[ㅇ○◦⊙]|[0O](?=\s+[가-힣(])|[가-하]\s*[.)](?=\s)|[①-⑮❶-❿])"),
    (3, r"(?:[-–—·•∙‧*※✓✔☞▪▫►]|[oe](?=\s+[가-힣]))"),
]
MARKER_RES = [(level, re.compile(r"^\s*" + pattern + r"\s*")) for level, pattern in MARKERS]
OPENERS = re.compile(r"^[\s\[(<{「『《〈|#:：]+")

# Order is priority (an exclusion heading can contain "지원대상", so exclusions are checked first).
HEADINGS = [
    ("boilerplate", r"(?:별\s*첨|별\s*지|붙\s*임|서\s*식)\s*(?:제\s*)?\d|개인\s*(?:신용\s*)?정보\s*(?:의\s*)?(?:수집|이용|제공|활용|처리)[^\n]{0,20}동의|(?:청렴\s*)?(?:서\s*약\s*서|확\s*약\s*서)|(?:기타\s*)?유의\s*사항|기타\s*사항|관련\s*(?:법령|규정)"),
    ("exclusions", r"(?:지원|신청|참여|참가|선정|모집|평가|접수)\s*(?:대상)?\s*(?:에서\s*)?(?:제외|제한|배제)(?:\s*(?:대상|사항|조건|사유|업종|기업))?|제외\s*(?:대상|업종|사항|기업)|결격\s*(?:사유|요건)|(?:참가|참여|신청)\s*자격\s*(?:의\s*)?제한|중복\s*(?:수혜|지원|참여|신청)(?:\s*(?:제한|불가|금지))?"),
    ("contact", r"(?:(?:신청|접수|사업|기타|관련)\s*(?:및\s*)?)?문\s*의(?:\s*(?:처|사항|안내))?|연\s*락\s*처|담당\s*(?:자|부서)|안내\s*처|상담\s*(?:전화|문의|처)"),
    ("documents", r"(?:제출|구비|신청|필수|접수|증빙)\s*서류|(?:신청|접수|제출|참여)\s*(?:방\s*법|처|기\s*간|절\s*차|기한|요령)|지원\s*(?:방\s*법|절\s*차|처(?![리음]))|(?:접수|신청|제출)\s*(?:및\s*(?:접수|제출|방법))|모집\s*(?:기간|방법)|공고\s*기간"),
    ("evaluation", r"(?:평가|심사)\s*(?:기준|방법|절차|항목|지표|배점|및\s*선정)|선정\s*(?:기준|절차|방법|평가|및\s*평가)|가\s*점|우대\s*(?:사항|조건|대상|기업)|배\s*점|추진\s*(?:절차|일정)"),
    ("funding", r"지원\s*(?:내\s*용|규\s*모|금\s*액|한\s*도|사\s*항|혜\s*택|조\s*건|예\s*산|기\s*간|비\s*율|분\s*야\s*및\s*(?:내용|규모))|사\s*업\s*비|자\s*부\s*담|(?:기업|민간|참여기업)\s*부담(?:금|률)?|보\s*조\s*(?:율|금)|(?:협약|사업|수행)\s*기간"),
    ("eligibility", r"(?:지원|신청|참여|참가|선정|모집|접수|가입|응모)\s*(?:대\s*상|자\s*격)|자격\s*요건|응모\s*자격|대\s*상(?=\s*[:：|])"),
]
HEADING_RES = [(bucket, re.compile(pattern)) for bucket, pattern in HEADINGS]
# The keyword is a word inside a sentence, not a heading ("지원대상으로 선정된", "지원내용은 ...").
PARTICLE_AFTER = re.compile(r"^(?:으로|로\s|은\s|는\s|이\s|가\s|을\s|를\s|의\s|에\s*(?:대|해|따|게)|에서\s|자(?:로|는|가)\s|인\s|중\s)")
HEADING_MAX_OFFSET = 14


def split_marker(line):
    for level, regex in MARKER_RES:
        m = regex.match(line)
        if m:
            return level, line[m.end():]
    return None, line.strip()


def heading_of(line):
    """(bucket or None, bullet level or None). Bucket None with a level = a heading candidate outside the known categories."""
    level, rest = split_marker(line)
    rest = OPENERS.sub("", rest)
    for bucket, regex in HEADING_RES:
        m = regex.search(rest[:60])
        if not m:
            continue
        offset = HEADING_MAX_OFFSET if bucket != "boilerplate" else 4
        if m.start() > offset:
            continue
        after = rest[m.end():]
        if PARTICLE_AFTER.match(after):
            continue
        # A long sentence with neither a bullet nor punctuation is not a heading.
        if level is None and len(rest) > 45 and not re.match(r"^\s*[\]\)>」』】]?\s*[:：|]", after):
            continue
        return bucket, level
    plain_title = level is not None and level <= 2 and 2 <= len(rest.strip()) <= 30 and not re.search(r"[.。]$|다$|함$|음$", rest.strip())
    return None, level if plain_title else None


CONTACT_HINT = re.compile(r"@|☎|(?<!\d)0\d{1,2}\s*[-).]\s*\d{3,4}|(?<!\d)1[568]\d{2}-\d{4}|홈페이지|https?://|www\.|(?:팀|센터|진흥원|재단|공사|테크노파크|협회|시청|군청|구청|담당)")
CONTACT_IDLE_LINES = 5


def split_blocks(body):
    """Split the body into (bucket|None, [lines]) chunks in original line order. Lines are never modified."""
    blocks = []
    current, current_level = None, None
    chunk = []
    idle = 0  # consecutive lines without contact info inside a contact section

    def flush():
        if any(l.strip() for l in chunk):
            blocks.append((current, list(chunk)))
        chunk.clear()

    for line in body.split("\n"):
        if not line.strip():
            chunk.append(line)
            continue
        bucket, level = heading_of(line)
        if current == "contact" and not bucket:
            idle = 0 if CONTACT_HINT.search(line) else idle + 1
            # Posters and forms continue with other content after the contact block, without a heading.
            if idle > CONTACT_IDLE_LINES:
                flush()
                current, current_level = None, None
        if bucket:
            idle = 0
            # A deeper bullet inside a section (e.g. "- application guidance training" under "지원내용") does not start a new section.
            deeper = current and current != "boilerplate" and level == 3 and (current_level or 1) < 3 and bucket not in ("exclusions", "contact")
            if not deeper:
                flush()
                current, current_level = bucket, level
        elif level is not None and current and level <= (current_level or 1):
            flush()
            current, current_level = None, None
        chunk.append(line)
    flush()
    return blocks


def sections_of(blocks):
    out = {name: [] for name in BUCKETS}
    for bucket, lines in blocks:
        if bucket:
            out[bucket].append("\n".join(lines).strip())
    return {name: "\n\n".join(parts) for name, parts in out.items() if parts}


# -- Contacts -------------------------------------------------
SEP = r"\s*[-–—－‐.)]\s*"
PHONE_RE = re.compile(
    r"(?<![\d.-])\(?(0(?:2|[3-6][1-5]|10|70|80|50\d?))\)?(?:" + SEP + r"|\s+)(\d{3,4})(?:\s*[-–—－‐.]\s*|\s+)(\d{4})(?!\d)"
    r"|(?<![\d.-])(1(?:5|6|8)\d{2})\s*[-–—－‐]\s*(\d{4})(?!\d)"
)
SHORT_RE = re.compile(r"(?:☎|국번\s*없이|콜\s*센터|통합\s*(?:상담|콜)|문의|상담|중소기업)[^\n\d]{0,20}?(?<![\d,.-])(1357|1379|1397|1350|1332)(?![\d,.만원-])")
# Inside a contact section, SME helpline numbers listed without a keyword ("02-000-0000, 1357") are accepted too.
LISTED_1357_RE = re.compile(r"[,/(☎:]\s*(1357)(?!\s*(?:[\d,.\-]|만|원|억|건|명|개))")
FAX_BEFORE = re.compile(r"(?:fax|팩\s*스|(?<![A-Za-z])F\s*[.:)])\s*[.:：)]?\s*$", re.I)
EMAIL_RE = re.compile(r"(?<![\w.+-])([A-Za-z0-9][\w.+-]*@[A-Za-z0-9][A-Za-z0-9-]*(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})(?![\w-])")
URL_RE = re.compile(r"https://[A-Za-z0-9\-._~%]+\.[A-Za-z]{2,}(?::\d+)?(?:/[A-Za-z0-9\-._~:/?#\[\]@!$&'*+,;=%()]*)?")
APPLY_CONTEXT = re.compile(r"신\s*청|접\s*수|지원\s*하기|참여\s*(?:방법|하기)|바로\s*가기|apply|forms\.gle|docs\.google\.com/forms", re.I)
ORG_RE = re.compile(r"((?:\([재사]\)\s*)?[가-힣A-Za-z][가-힣A-Za-z0-9·ㆍ]{1,19}(?:진흥원|진흥회|진흥공단|진흥재단|테크노파크|창조경제혁신센터|지원센터|혁신센터|상공회의소|산학협력단|연구원|개발원|평가원|재단|협회|공사|공단|시청|군청|구청|도청|사무국))")
DEPT_RE = re.compile(r"(?<![가-힣])([가-힣A-Za-z0-9·ㆍ]{1,16}(?:팀|본부)|[가-힣·ㆍ]{0,10}(?:지원|사업|정책|경제|산업|협력|기업|진흥|육성|창업|투자|통상)(?:과|부|실))(?![가-힣])")
DEPT_STOP = {"지원사업부", "참여사업부", "사업과", "지원과", "사업부", "지원부", "사업실", "지원실", "중소벤처기업부", "산업통상부", "산업통상자원부"}
ORG_STOP = re.compile(r"^(?:주임|선임|책임|수석|전임)연구원$")
# Filling examples in forms (sample numbers, aaa@...) are not contacts.
PLACEHOLDER_PHONE = re.compile(r"1234-?5678|2345-?6789|0000-?0000|1111-?1111")
PLACEHOLDER_EMAIL = re.compile(r"^(?:a{2,}|abc\w{0,4}|x{2,}|o{2,}|test|sample|example|hong\w*)@|@(?:example\.|abc\.|aaa|bbb|xxx|ooo)", re.I)
MAX_PHONES = 4
MAX_EMAILS = 4
MAX_URLS = 3


def uniq(values):
    return list(dict.fromkeys(values))


def phones_in(text, listed=False):
    found = []
    for line in text.split("\n"):
        hits = []
        for m in PHONE_RE.finditer(line):
            if FAX_BEFORE.search(line[max(0, m.start() - 10):m.start()]):
                continue
            hits.append((m.start(), "-".join(g for g in m.groups() if g)))
        for regex in (SHORT_RE, LISTED_1357_RE) if listed else (SHORT_RE,):
            hits.extend((m.start(1), m.group(1)) for m in regex.finditer(line))
        found.extend(number for _, number in sorted(hits))
    return uniq(found)


def contact_of(blocks):
    """Look at the contact section first; fill missing items from the whole body minus forms and notes."""
    lines_of = lambda keep: "\n".join("\n".join(lines) for bucket, lines in blocks if keep(bucket))
    primary = lines_of(lambda b: b == "contact")
    rest = lines_of(lambda b: b not in ("contact", "boilerplate"))
    tail = lines_of(lambda b: b == "boilerplate")
    # Mobile numbers are kept only when written in the contact section (numbers elsewhere may not be the official desk).
    phones = uniq(phones_in(primary, listed=True) + [p for p in phones_in(rest) if not p.startswith("010-")])
    emails = uniq(EMAIL_RE.findall(primary) + EMAIL_RE.findall(rest))
    # Some notices put the contact at the end of the notes. Only used when nothing was found elsewhere (blank form numbers do not match the regex).
    if not phones and not emails:
        phones, emails = [p for p in phones_in(tail) if not p.startswith("010-")], uniq(EMAIL_RE.findall(tail))
    phones = [p for p in phones if not PLACEHOLDER_PHONE.search(p)]
    emails = [e for e in emails if not PLACEHOLDER_EMAIL.search(e)]

    urls = []
    lines = "\n".join([primary, lines_of(lambda b: b == "documents"), rest]).split("\n")
    for i, line in enumerate(lines):
        for m in URL_RE.finditer(line):
            context = " ".join(lines[max(0, i - 1):i + 1])
            if APPLY_CONTEXT.search(context):
                urls.append(m.group(0).rstrip(".,;:'\")]("))

    near = primary or "\n".join(l for l in rest.split("\n") if PHONE_RE.search(l) or EMAIL_RE.search(l))
    org = next((name for name in (re.sub(r"^및", "", m.group(1)).strip() for m in ORG_RE.finditer(near)) if not ORG_STOP.search(name)), None)
    dept = next((m.group(1) for m in DEPT_RE.finditer(near) if m.group(1) not in DEPT_STOP), None)
    out = {}
    if org:
        out["org"] = org
    if dept:
        out["dept"] = dept
    out.update({"phones": phones[:MAX_PHONES], "emails": emails[:MAX_EMAILS], "applyUrls": uniq(urls)[:MAX_URLS]})
    return out


def has_contact(contact):
    return bool(contact.get("phones") or contact.get("emails") or contact.get("org"))


# -- Notice lineage ---------------------------------------------
SIDO = r"(?:전남광주|서울|부산|대구|인천|광주|대전|울산|세종|경기|강원|충북|충남|전북|전남|경북|경남|제주|전국|수도권|충청|호남|영남)(?:특별자치시|특별자치도|특별시|광역시|시|도)?"
REGION_TAG = re.compile(r"[\[【(]\s*" + SIDO + r"(?:\s*[ㆍ·,/・‧]\s*" + SIDO + r")*\s*[\]】)]")
REVISION = r"수정|변경|정정|연장|재공고|재모집|추가|긴급|상시|예비|마감|접수\s*중|\d+\s*차|상반기|하반기"
REVISION_TAG = re.compile(r"[\[【(<]\s*[^\[\]()【】<>]{0,6}(?:" + REVISION + r")[^\[\]()【】<>]{0,10}[\]】)>]")
SERIES_NOISE = [
    r"(?:19|20)\d{2}\s*[~\-–]\s*(?:19|20)?\d{2}\s*년?도?",
    r"(?:FY\s*)?(?<!\d)20\d{2}(?!\d)\s*(?:년\s*도|년)?",
    r"[’'‘`]\s*\d{2}\s*년?도?",
    r"(?<!\d)2[3-9]\s*년\s*(?:도)?(?!\s*(?:이내|미만|이하|이상|차|간))",
    r"(?<!\d)\d{1,2}\s*월(?:\s*[~\-–·ㆍ]\s*\d{1,2}\s*월)?(?:\s*\d(?:\s*[~\-–·ㆍ]\s*\d)?\s*주(?:차)?)?",
    r"(?:제\s*)?(?<!\d)\d{1,3}\s*(?:차(?!\s*(?:산업|전지|년))|회(?!\s*의)|기(?![가-힣]))(?:\s*[~\-–·ㆍ,]\s*\d{1,3}\s*(?:차|회|기))?",
    r"상\s*반기|하\s*반기|(?<!\d)[1-4](?:\s*[~\-–·ㆍ,]\s*[1-4])*\s*(?:/\s*4\s*)?분기",
    r"추가\s*[ㆍ·,]\s*(?:변경|수정)(?:\s*(?:신청|모집))?",
    r"(?:수정|변경|정정|연장|재)\s*공고|(?:모집|접수|신청)?\s*(?:기간\s*)?연장|추가(?=\s*(?:모집|선정|공고|접수))|재\s*모집|상시(?=\s*(?:모집|접수))|수시(?=\s*(?:모집|접수))",
]
SERIES_NOISE_RES = [re.compile(p) for p in SERIES_NOISE]
# Boilerplate words at the end of titles. Stripped repeatedly until nothing more can be removed.
SERIES_TAIL = re.compile(r"\s*(?:(?:참여|참가|수혜|입주|지원|신청|대상)\s*(?:희망\s*)?(?:기업|업체|자|팀|대상|점포)?|(?:기업|업체|참여자|참가자)|(?<=\s)및|모집|선정|공고문?|안내|알림|계획|시행|접수|[ㆍ·,&\-])\s*$")


def series_key(title):
    """Title with year, round, region tag, revision/extension tag and boilerplate removed, so rounds of the same program share one key."""
    raw = str(title or "").strip()
    if not raw:
        return ""
    t = REGION_TAG.sub(" ", raw)
    t = REVISION_TAG.sub(" ", t)
    for regex in SERIES_NOISE_RES:
        t = regex.sub(" ", t)
    t = re.sub(r"[\[\]【】()<>「」『』｢｣《》〈〉\"'“”‘’]", " ", t)
    t = re.sub(r"\s+", " ", t).strip()
    while True:
        cut = SERIES_TAIL.sub("", t).strip()
        if cut == t or len(re.sub(r"\W", "", cut)) < 4:
            break
        t = cut
    key = re.sub(r"[\W_]+", "", t).lower()
    return key if len(key) >= 4 else re.sub(r"[\W_]+", "", raw).lower()


# -- Priority assembly of text for the optional LLM step ---------------
def clip(text, size):
    """The first `size` characters of the original passage, cut at a line boundary when possible."""
    if len(text) <= size:
        return text
    cut = text.rfind("\n", 0, size)
    return text[:cut if cut > size * 0.6 else size]


def prioritize_text(body, limit=4500):
    """Order: eligibility, exclusions, funding, evaluation, then the rest. Every piece is a verbatim contiguous passage of the source."""
    if len(body) <= limit:
        return body
    blocks = split_blocks(body)
    sections = sections_of(blocks)
    picked, used = [], 0

    def room():
        return limit - used - (2 if picked else 0)

    wanted = [(name, sections[name], cap) for name, cap in PRIORITY if sections.get(name)]
    scale = limit / 4500
    for index, (name, text, cap) in enumerate(wanted):
        part = clip(text, min(int(cap * scale), room()))
        if len(part.strip()) < 2:
            continue
        picked.append([name, part, text])
        used += len(part) + (2 if len(picked) > 1 else 0)
    # Remaining budget first extends the truncated priority sections, in the same order.
    for item in picked:
        _, part, text = item
        if len(part) < len(text) and limit - used > 40:
            longer = clip(text, len(part) + limit - used)
            if len(longer) > len(part):
                used += len(longer) - len(part)
                item[1] = longer
    out = [part.strip("\n") for _, part, _ in picked]
    skip = {name for name, _ in PRIORITY} | {"boilerplate"}
    others = [(b, "\n".join(lines).strip("\n")) for b, lines in blocks if b not in skip]
    # The rest in order (documents, uncategorised body); contact goes last.
    others.sort(key=lambda item: item[0] == "contact")
    for _, text in others:
        part = clip(text, limit - len("\n\n".join(out)) - 2)
        if len(part.strip()) < 2:
            continue
        out.append(part)
        if limit - len("\n\n".join(out)) <= 40:
            break
    return "\n\n".join(out)[:limit]


def parse(text, title="", source=""):
    body = body_of(text)
    blocks = split_blocks(body)
    return {
        **({"source": source} if source else {}),
        "bodyChars": len(body),
        "sections": sections_of(blocks),
        "contact": contact_of(blocks),
        "seriesKey": series_key(title),
    }


# -- Batch tagging -----------------------------------------------
def safe_id(value):
    return re.sub(r"[^\w.-]", "_", str(value), flags=re.ASCII)


def kst_today():
    return datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=9))).date().isoformat()


def tag_record(path, contact, key, dry_run=False):
    """Add or update only `contact` and `seriesKey`. Returns True when the record changed."""
    with open(path, encoding="utf-8") as f:
        raw = f.read()
    record = json.loads(raw)
    before = (record.get("contact"), record.get("seriesKey"))
    if has_contact(contact):
        record["contact"] = contact
    else:
        record.pop("contact", None)
    if key:
        record["seriesKey"] = key
    if before == (record.get("contact"), record.get("seriesKey")):
        return False
    if not dry_run:
        with open(path, "w", encoding="utf-8") as f:
            f.write(json.dumps(record, ensure_ascii=False, indent=2) + ("\n" if raw.endswith("\n") else ""))
    return True


def run_batch(args):
    with open(args.grants, encoding="utf-8") as f:
        grants = json.load(f).get("grants", [])
    today = args.today or kst_today()
    active = [g for g in grants if not g.get("deadline") or g["deadline"] >= today]
    counts = Counter()
    clusters = {}
    for g in active:
        sid = safe_id(g["id"])
        key = series_key(g.get("title"))
        clusters.setdefault(key, []).append({"id": g["id"], "title": g.get("title", ""), "source": g.get("source", ""), "deadline": g.get("deadline")})
        md = os.path.join(args.extracted, sid + ".md")
        record = os.path.join(args.verified, sid + ".json")
        if not os.path.exists(md):
            counts["noBody"] += 1
            continue
        with open(md, encoding="utf-8", errors="replace") as f:
            result = parse(f.read(), g.get("title", ""), g.get("source", ""))
        counts["parsed"] += 1
        for name in BUCKETS:
            counts["section:" + name] += name in result["sections"]
        counts["section:anyCore"] += any(n in result["sections"] for n in ("eligibility", "exclusions", "funding", "evaluation"))
        counts["long"] += result["bodyChars"] > 4500
        contact = result["contact"]
        for field in ("phones", "emails", "applyUrls", "org", "dept"):
            counts["contact:" + field] += bool(contact.get(field))
        counts["contact:phoneOrEmail"] += bool(contact["phones"] or contact["emails"])
        counts["contact:any"] += has_contact(contact)
        if not os.path.exists(record):
            counts["noRecord"] += 1
            continue
        counts["tagged"] += 1
        counts["changed"] += tag_record(record, contact, result["seriesKey"], args.dry_run)
    repeated = sorted((v for v in clusters.values() if len(v) > 1), key=len, reverse=True)
    stats = {
        "today": today, "pool": len(grants), "active": len(active), "counts": dict(sorted(counts.items())),
        "seriesKeys": len(clusters), "repeatedKeys": len(repeated), "repeatedNotices": sum(len(v) for v in repeated),
        "topClusters": [{"seriesKey": series_key(v[0]["title"]), "size": len(v), "notices": v[:6]} for v in repeated[:15]],
    }
    if args.stats:
        with open(args.stats, "w", encoding="utf-8") as f:
            json.dump(stats, f, ensure_ascii=False, indent=2)
    print(json.dumps({k: v for k, v in stats.items() if k != "topClusters"}, ensure_ascii=False, indent=2))


def main(argv=None):
    parser = argparse.ArgumentParser(description="Zero-LLM notice section split, contacts and seriesKey")
    parser.add_argument("file", nargs="?", help="extracted .md (or HTML); '-' reads stdin")
    parser.add_argument("--title", default="")
    parser.add_argument("--source", default="")
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--prioritize-text", action="store_true")
    parser.add_argument("--limit", type=int, default=4500)
    parser.add_argument("--batch", action="store_true")
    parser.add_argument("--grants", default="data/grants.json")
    parser.add_argument("--extracted", default="data/extracted")
    parser.add_argument("--verified", default="data/verified")
    parser.add_argument("--today", default="")
    parser.add_argument("--stats", default="")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args(argv)
    if args.limit < 1:
        parser.error("--limit must be 1 or greater")
    if args.batch:
        return run_batch(args)
    if not args.file:
        parser.error("a file path or '-' is required")
    if args.file == "-":
        text = sys.stdin.buffer.read().decode("utf-8", "replace")
    else:
        with open(args.file, encoding="utf-8", errors="replace") as f:
            text = f.read()
    title = args.title
    if not title:
        m = re.search(r"^# (.+)$", text[:1000], re.M)
        title = m.group(1) if m and text.startswith("<!-- id:") else ""
    if args.prioritize_text:
        out = prioritize_text(body_of(text), args.limit)
        print(json.dumps({"text": out, "chars": len(out)}, ensure_ascii=False)) if args.json else sys.stdout.write(out)
        return None
    result = parse(text, title, args.source)
    if args.json:
        print(json.dumps(result, ensure_ascii=False))
    else:
        for name, value in result["sections"].items():
            print(f"== {name} ({len(value)} chars)\n{value}\n")
        print("== contact", json.dumps(result["contact"], ensure_ascii=False))
        print("== seriesKey", result["seriesKey"])
    return None


if __name__ == "__main__":
    main()
