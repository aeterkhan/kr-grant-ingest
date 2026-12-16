#!/usr/bin/env python3
"""General-purpose attachment text / OCR extractor (zero LLM tokens, standard library only).

    python3 python/ocr_and_extract.py <file> [<file> ...] [--max-pages=25] [--json]

Reads zip, pdf (OCR when there is no text layer), png/jpg/webp (OCR) and docx/pptx/xlsx.
With --json it prints { ok, method, pages, chars, text, sourceFile, hwpPath?, error? } and exits 0.
When the best candidate inside a zip is hwp/hwpx, a temporary path (hwpPath) is returned and the
caller must delete its directory (tempDir).
OCR: Apple Vision on macOS when available, otherwise tesseract (kor+eng) - this is the default on Linux.
Set KRGI_NO_VISION=1 to force tesseract on macOS.
"""

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
import xml.etree.ElementTree as ET

HERE = os.path.dirname(os.path.abspath(__file__))
SWIFT_SOURCE = os.path.join(HERE, "vision_ocr.swift")
CACHE_DIR = os.path.join(os.environ.get("XDG_CACHE_HOME") or os.path.join(os.path.expanduser("~"), ".cache"), "kr-grant-ingest")
VISION_BINARY = os.path.join(CACHE_DIR, "vision-ocr")

HWP_EXT = (".hwp", ".hwpx")
OFFICE_EXT = (".docx", ".pptx", ".xlsx")
IMAGE_EXT = (".png", ".jpg", ".jpeg", ".webp")
SUPPORTED_EXT = HWP_EXT + (".pdf",) + OFFICE_EXT + IMAGE_EXT

MIN_PDF_CHARS = 200          # fewer non-space characters than this = treat as a scanned PDF
DEFAULT_MAX_PAGES = 25
OCR_DPI = 200
MAX_RENDER_WIDTH = 2600      # poster-sized PDFs (thousands of pt) would become hundreds of millions of pixels at 200 dpi
MAX_ZIP_ENTRIES = 500
MAX_ENTRY_BYTES = 80 * 1024 * 1024
MAX_XML_BYTES = 40 * 1024 * 1024
MAX_ZIP_CANDIDATES = 3


class ExtractError(Exception):
    """A failure with a code: encrypted, unsupported, corrupt, ocr-unavailable, empty, unsafe, missing."""

    def __init__(self, code, detail=""):
        super().__init__(f"{code}: {detail}" if detail else code)
        self.code = code


def char_count(text):
    return len(re.sub(r"\s", "", text or ""))


def result(method, pages, text, source, **extra):
    text = re.sub(r"\n{3,}", "\n\n", text or "").strip()
    return {"ok": True, "method": method, "pages": pages, "chars": char_count(text), "text": text, "sourceFile": source, **extra}


# -- OCR --------------------------------------------------------
def vision_binary():
    """macOS only. Builds the binary with swiftc -O when it is missing or older than the source. None on any failure."""
    if sys.platform != "darwin" or os.environ.get("KRGI_NO_VISION") or not os.path.exists(SWIFT_SOURCE):
        return None

    def fresh():
        try:
            st = os.stat(VISION_BINARY)
        except OSError:
            return False
        # Never run a binary that is not owned by the current user.
        return st.st_uid == os.getuid() and st.st_mtime >= os.path.getmtime(SWIFT_SOURCE)

    if fresh():
        return VISION_BINARY
    swiftc = shutil.which("swiftc")
    if not swiftc:
        return None
    os.makedirs(CACHE_DIR, mode=0o700, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="krgi-swiftc-", dir=CACHE_DIR) as work:
        out = os.path.join(work, "vision-ocr")
        proc = subprocess.run([swiftc, "-O", SWIFT_SOURCE, "-o", out], capture_output=True, timeout=300)
        if proc.returncode != 0:
            sys.stderr.write(proc.stderr.decode("utf-8", "replace")[-800:])
            return None
        try:
            shutil.move(out, VISION_BINARY)
        except OSError:
            return None
    return VISION_BINARY if fresh() else None


def run_vision(binary, images):
    proc = subprocess.run([binary, "--json", *images], capture_output=True, timeout=600)
    data = json.loads(proc.stdout.decode("utf-8"))
    if not any(r.get("ok") for r in data["results"]):
        raise ExtractError("corrupt", "Vision could not open the image")
    return "\n\n".join(r.get("text", "") for r in data["results"])


def run_tesseract(binary, images):
    texts, opened = [], 0
    for image in images:
        proc = subprocess.run([binary, image, "stdout", "-l", "kor+eng", "--psm", "6"], capture_output=True, timeout=300)
        if proc.returncode == 0:
            opened += 1
            texts.append(proc.stdout.decode("utf-8", "replace"))
        elif re.search(rb"Failed loading language|Error opening data file", proc.stderr):
            raise ExtractError("ocr-unavailable", "tesseract Korean language data (kor) is not installed")
    if not opened:
        raise ExtractError("corrupt", "tesseract could not open the image")
    return "\n\n".join(texts)


def ocr_images(images):
    """(method, text). With no OCR tool at all this raises ocr-unavailable, which must not be treated as a permanent failure."""
    errors = []
    vision = vision_binary()
    if vision:
        try:
            text = run_vision(vision, images)
            if char_count(text):
                return "ocr-vision", text
        except (ExtractError, OSError, ValueError, subprocess.SubprocessError) as e:
            errors.append(e)
    tesseract = shutil.which("tesseract")
    if tesseract:
        try:
            return "ocr-tesseract", run_tesseract(tesseract, images)
        except (ExtractError, OSError, subprocess.SubprocessError) as e:
            errors.append(e)
    if vision and not errors:
        return "ocr-vision", ""
    if not vision and not tesseract:
        raise ExtractError("ocr-unavailable", "neither Apple Vision nor tesseract is available")
    first = errors[0]
    raise first if isinstance(first, ExtractError) else ExtractError("ocr-unavailable", str(first)[:120])


def extract_image(path, **_):
    method, text = ocr_images([path])
    return result(method, 1, text, os.path.basename(path))


# ── PDF ──────────────────────────────────────────────────────
def render_dpi(path):
    """Based on the first page width; lowers the dpi so the rendered width stays under MAX_RENDER_WIDTH."""
    pdfinfo = shutil.which("pdfinfo")
    if not pdfinfo:
        return OCR_DPI
    proc = subprocess.run([pdfinfo, path], capture_output=True, timeout=60)
    m = re.search(r"^Page size:\s+([\d.]+) x ([\d.]+)", proc.stdout.decode("utf-8", "replace"), re.M)
    if not m or float(m.group(1)) <= 0:
        return OCR_DPI
    return max(20, min(OCR_DPI, int(MAX_RENDER_WIDTH * 72 / float(m.group(1)))))


def extract_pdf(path, max_pages=DEFAULT_MAX_PAGES):
    pdftotext = shutil.which("pdftotext")
    if not pdftotext:
        raise ExtractError("ocr-unavailable", "pdftotext is not installed (poppler-utils)")
    proc = subprocess.run([pdftotext, "-layout", path, "-"], capture_output=True, timeout=300)
    if proc.returncode != 0:
        stderr = proc.stderr.decode("utf-8", "replace")
        if re.search(r"password|encrypt", stderr, re.I):
            raise ExtractError("encrypted", "encrypted PDF")
        raise ExtractError("corrupt", stderr.strip()[:120])
    text = proc.stdout.decode("utf-8", "replace")
    pages = text.count("\f") or 1
    if char_count(text) >= MIN_PDF_CHARS:
        return result("pdftotext", pages, text.replace("\f", "\n"), os.path.basename(path))

    pdftoppm = shutil.which("pdftoppm")
    if not pdftoppm:
        raise ExtractError("ocr-unavailable", "pdftoppm is not installed (poppler-utils)")
    with tempfile.TemporaryDirectory(prefix="krgi-ocr-") as work:
        subprocess.run([pdftoppm, "-png", "-r", str(render_dpi(path)), "-f", "1", "-l", str(max_pages), path, os.path.join(work, "p")],
                       capture_output=True, timeout=600, check=False)
        images = sorted((os.path.join(work, n) for n in os.listdir(work) if n.endswith(".png")),
                        key=lambda p: int(re.search(r"-(\d+)\.png$", p).group(1)))
        if not images:
            raise ExtractError("corrupt", "PDF rendering produced no pages")
        method, ocr_text = ocr_images(images)
    if char_count(ocr_text) <= char_count(text):
        return result("pdftotext", pages, text.replace("\f", "\n"), os.path.basename(path))
    return result(method, len(images), ocr_text, os.path.basename(path), totalPages=pages, truncated=pages > max_pages)


# -- Office (OOXML) ---------------------------------------------
def local(tag):
    return tag.rsplit("}", 1)[-1]


def read_xml(archive, name):
    info = archive.getinfo(name)
    if info.file_size > MAX_XML_BYTES:
        raise ExtractError("unsafe", f"XML too large: {name}")
    data = archive.read(info)
    # Valid OOXML has no DTD. Rejecting it blocks entity-expansion attacks.
    if b"<!DOCTYPE" in data[:4096] or b"<!ENTITY" in data:
        raise ExtractError("unsafe", f"XML with a DTD: {name}")
    return ET.fromstring(data)


def runs_text(node):
    out = []
    for el in node.iter():
        name = local(el.tag)
        if name == "t":
            out.append(el.text or "")
        elif name == "tab":
            out.append("\t")
        elif name in ("br", "cr"):
            out.append("\n")
    return "".join(out)


def block_lines(node):
    """Paragraphs and tables (rows joined with ' | ') as lines, in document order. Shared by docx and pptx."""
    lines = []
    for child in node:
        name = local(child.tag)
        if name == "p":
            lines.append(runs_text(child))
        elif name == "tbl":
            for row in (r for r in child if local(r.tag) == "tr"):
                cells = [" ".join(s for s in block_lines(c) if s.strip()) for c in row if local(c.tag) == "tc"]
                lines.append(" | ".join(cells))
        else:
            lines.extend(block_lines(child))
    return lines


def numbered(names, pattern):
    found = [(int(m.group(1)), n) for n in names if (m := re.fullmatch(pattern, n))]
    return [n for _, n in sorted(found)]


def extract_docx(archive):
    lines = block_lines(read_xml(archive, "word/document.xml"))
    return 1, "\n".join(lines)


def extract_pptx(archive):
    slides = numbered(archive.namelist(), r"ppt/slides/slide(\d+)\.xml")
    blocks = [f"[Slide {i}]\n" + "\n".join(s for s in block_lines(read_xml(archive, n)) if s.strip()) for i, n in enumerate(slides, 1)]
    return len(slides), "\n\n".join(blocks)


def extract_xlsx(archive):
    names = archive.namelist()
    shared = []
    if "xl/sharedStrings.xml" in names:
        for item in read_xml(archive, "xl/sharedStrings.xml"):
            # rPh (phonetic guide text) is not body text.
            shared.append("".join(runs_text(c) for c in item if local(c.tag) in ("t", "r")))
    sheets = numbered(names, r"xl/worksheets/sheet(\d+)\.xml")
    blocks = []
    for i, name in enumerate(sheets, 1):
        lines = []
        for row in (el for el in read_xml(archive, name).iter() if local(el.tag) == "row"):
            values = []
            for cell in (c for c in row if local(c.tag) == "c"):
                kind = cell.get("t")
                v = next((c.text for c in cell if local(c.tag) == "v"), None)
                if kind == "s" and v is not None:
                    index = int(v)
                    value = shared[index] if 0 <= index < len(shared) else ""
                elif kind == "inlineStr":
                    value = runs_text(cell)
                else:
                    value = v or ""
                if value.strip():
                    values.append(value.strip())
            if values:
                lines.append(" | ".join(values))
        blocks.append(f"[Sheet {i}]\n" + "\n".join(lines))
    return len(sheets), "\n\n".join(blocks)


def extract_office(path, **_):
    ext = os.path.splitext(path)[1].lower()
    reader = {".docx": extract_docx, ".pptx": extract_pptx, ".xlsx": extract_xlsx}[ext]
    try:
        with zipfile.ZipFile(path) as archive:
            pages, text = reader(archive)
    except zipfile.BadZipFile:
        with open(path, "rb") as f:
            # Password-protected OOXML is an OLE container, not a zip.
            if f.read(8) == b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1":
                raise ExtractError("encrypted", "encrypted (or legacy) Office document")
        raise ExtractError("corrupt", "not a zip file")
    except (KeyError, ET.ParseError) as e:
        raise ExtractError("corrupt", str(e)[:120])
    return result(ext[1:], pages, text, os.path.basename(path))


# ── ZIP ──────────────────────────────────────────────────────
def decode_zip_name(info):
    """Without the UTF-8 flag zipfile decodes names as cp437. Recover the raw bytes and try UTF-8, then CP949 (which covers EUC-KR)."""
    if info.flag_bits & 0x800:
        return info.filename
    try:
        raw = info.filename.encode("cp437")
    except UnicodeEncodeError:
        return info.filename
    for encoding in ("utf-8", "cp949"):
        try:
            return raw.decode(encoding)
        except UnicodeDecodeError:
            continue
    return info.filename


def is_unsafe_name(name):
    """zip-slip: absolute paths, drive letters and parent-directory references."""
    normalized = name.replace("\\", "/")
    return (normalized.startswith("/") or bool(re.match(r"^[A-Za-z]:", normalized))
            or "\0" in normalized or ".." in normalized.split("/"))


NOTICE_RE = re.compile(r"공고|모집|안내|사업\s*계획|선정\s*계획")
FORM_RE = re.compile(r"서식|신청서|양식|결과보고|동의서|확약서|체크리스트|제출\s*서류|기술서|사업\s*계획서|작성\s*가이드|참고용")
BUNDLE_RE = re.compile(r"공고문|공고[\s_]*(?:및|과|와|[,·+&/])")


def is_form(name):
    return bool(FORM_RE.search(name)) and not BUNDLE_RE.search(name)


def type_rank(ext):
    if ext in HWP_EXT or ext == ".pdf":
        return 0
    if ext in OFFICE_EXT:
        return 2
    return 3


def rank_entry(name):
    base = os.path.basename(name.replace("\\", "/"))
    ext = os.path.splitext(base)[1].lower()
    group = 2 if is_form(base) else 0 if NOTICE_RE.search(base) else 1
    # Inside an archive HWP/HWPX is tried before PDF.
    return (group, type_rank(ext), 0 if ext in HWP_EXT else 1, base)


def extract_zip(path, max_pages=DEFAULT_MAX_PAGES):
    try:
        archive = zipfile.ZipFile(path)
    except zipfile.BadZipFile:
        raise ExtractError("corrupt", "not a zip file")
    zip_name = os.path.basename(path)
    with archive:
        infos = [i for i in archive.infolist() if not i.is_dir()]
        if len(infos) > MAX_ZIP_ENTRIES:
            raise ExtractError("unsafe", f"{len(infos)} entries")
        entries, rejected = [], []
        for info in infos:
            name = decode_zip_name(info)
            if is_unsafe_name(name) or is_unsafe_name(info.filename):
                rejected.append(name)
                continue
            base = os.path.basename(name)
            if name.startswith("__MACOSX/") or base.startswith("._"):
                continue
            if os.path.splitext(base)[1].lower() in SUPPORTED_EXT and info.file_size <= MAX_ENTRY_BYTES:
                entries.append((name, info))
        listing = [n for n, _ in entries]
        if not entries:
            if rejected:
                raise ExtractError("unsafe", f"only path-escaping entries: {rejected[0][:80]}")
            raise ExtractError("unsupported", "no readable file")
        entries.sort(key=lambda e: rank_entry(e[0]))
        has_non_form = any(rank_entry(n)[0] < 2 for n, _ in entries)
        candidates = [e for e in entries if not has_non_form or rank_entry(e[0])[0] < 2][:MAX_ZIP_CANDIDATES]

        work = tempfile.mkdtemp(prefix="krgi-zip-")
        keep = False
        try:
            failure = None
            for index, (name, info) in enumerate(candidates):
                if info.flag_bits & 0x1:
                    failure = ExtractError("encrypted", "encrypted archive")
                    continue
                ext = os.path.splitext(name)[1].lower()
                target = os.path.join(work, f"{index}{ext}")  # names inside the archive are never used as paths
                with archive.open(info) as src, open(target, "wb") as dst:
                    shutil.copyfileobj(src, dst)
                inner = {"extractedViaZip": True, "innerName": os.path.basename(name), "entries": listing[:50], "rejectedEntries": len(rejected)}
                if ext in HWP_EXT:
                    keep = True
                    return {"ok": True, "method": "zip-hwp", "pages": 0, "chars": 0, "text": "", "sourceFile": zip_name,
                            "hwpPath": target, "tempDir": work, **inner}
                try:
                    out = extract_file(target, max_pages)
                except ExtractError as e:
                    failure = e
                    continue
                if out["chars"]:
                    return {**out, "sourceFile": zip_name, **inner}
                failure = ExtractError("empty", os.path.basename(name)[:80])
            raise failure
        finally:
            if not keep:
                shutil.rmtree(work, ignore_errors=True)


def extract_file(path, max_pages=DEFAULT_MAX_PAGES):
    if not os.path.isfile(path):
        raise ExtractError("missing", path)
    ext = os.path.splitext(path)[1].lower()
    if ext == ".zip":
        return extract_zip(path, max_pages=max_pages)
    if ext == ".pdf":
        return extract_pdf(path, max_pages=max_pages)
    if ext in IMAGE_EXT:
        return extract_image(path)
    if ext in OFFICE_EXT:
        return extract_office(path)
    raise ExtractError("unsupported", ext or "no extension")


def safe_extract(path, max_pages):
    try:
        return extract_file(path, max_pages)
    except ExtractError as e:
        code, message = e.code, str(e)
    except subprocess.TimeoutExpired:
        code, message = "timeout", "timeout"
    except RuntimeError as e:  # zipfile raises RuntimeError when a password is required
        code = "encrypted" if "password" in str(e) else "error"
        message = str(e)
    except Exception as e:  # noqa: BLE001 - by contract every failure is returned as JSON
        code, message = "error", f"{type(e).__name__}: {e}"
    return {"ok": False, "method": None, "pages": 0, "chars": 0, "text": "", "sourceFile": os.path.basename(path),
            "errorCode": code, "error": message[:200]}


def main(argv):
    max_pages, as_json, files = DEFAULT_MAX_PAGES, False, []
    for arg in argv:
        if arg == "--json":
            as_json = True
        elif arg.startswith("--max-pages="):
            max_pages = max(1, int(arg.split("=", 1)[1]))
        else:
            files.append(arg)
    if not files:
        sys.stderr.write(__doc__ or "")
        return 2
    outputs = [safe_extract(f, max_pages) for f in files]
    if as_json:
        print(json.dumps(outputs[0] if len(outputs) == 1 else outputs, ensure_ascii=False))
        return 0
    for out in outputs:
        print(out["text"] if out["ok"] else f"! {out['error']}")
    return 0 if all(o["ok"] for o in outputs) else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
