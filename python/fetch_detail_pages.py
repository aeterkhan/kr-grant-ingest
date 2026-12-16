#!/usr/bin/env python3
"""Detail-page body and hidden-attachment collector (zero LLM tokens, python3 + bs4).

    python3 python/fetch_detail_pages.py --source=<ccei|kocca|startuprecipe|s2bridge> --url=<sourceUrl>
                                         [--summary=<API summary>] [--html-file=<saved HTML>] [--html-out=<path>]
    python3 python/fetch_detail_pages.py --source=<...> --download=<url> --out=<path>

Prints one line of JSON (exit 0). Only https and the per-source allowlisted hosts are requested
(config/allowed-hosts.json); every redirect hop is re-checked, hosts that resolve to non-public
addresses are refused (SSRF guard), and robots.txt is honoured (python/robots.py).
`meaningful` is true only when the body is clearly longer / more structured than the API summary.

startuprecipe and s2bridge are opt-in: set KRGI_ENABLE_STARTUPRECIPE=1 / KRGI_ENABLE_S2BRIDGE=1 (see README).
"""

import http.cookiejar
import ipaddress
import json
import os
import re
import socket
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from robots import RobotsChecker  # noqa: E402  (dependency-free, same folder)

HERE = os.path.dirname(os.path.abspath(__file__))
HOSTS_FILE = os.path.join(HERE, "..", "config", "allowed-hosts.json")
OPT_IN_SOURCES = ("startuprecipe", "s2bridge")


def load_allowed_hosts(path=HOSTS_FILE):
    with open(path, encoding="utf-8") as f:
        cfg = json.load(f)
    hosts = {source: set(h.lower() for h in names) for source, names in cfg.get("detailPages", {}).items()}
    for source, names in cfg.get("optIn", {}).items():
        hosts[source] = set(h.lower() for h in names)
    return hosts


ALLOWED_HOSTS = load_allowed_hosts()


def opt_in_enabled(source, env=os.environ):
    return source not in OPT_IN_SOURCES or env.get("KRGI_ENABLE_" + source.upper()) == "1"


# body: announcement body block - scope: where attachment links are looked for - drop: parts removed from the body
RULES = {
    "ccei": {"body": ".brd_viewer .vw_article", "scope": ".brd_viewer", "drop": []},
    # The board frame mixes in site-wide material (policy zip files): only links inside the body cell count as attachments.
    "kocca": {"body": ".board_view01 .board_cont", "scope": ".board_view01 .board_cont",
              "drop": [".contents_info", ".contents_manager", ".cont_layer_pop"]},
    "startuprecipe": {"body": ".content-inner", "scope": ".content-inner",
                      "drop": [".sharedaddy", ".sd-block", ".jeg_share_bottom_container", ".jnews_content_bottom_ads",
                               ".jnews_related_post_container", ".jnews_prev_next_container"]},
}
FILE_EXT = re.compile(r"\.(hwpx?|pdf|zip|docx|pptx|xlsx|png|jpe?g|webp)$", re.I)
MARKERS = re.compile(r"지원\s*대상|신청\s*(?:대상|자격|기간|방법)|모집\s*(?:대상|기간|분야|규모)|지원\s*(?:내용|규모|자격)|접수\s*(?:기간|방법)|제출\s*서류|선정\s*(?:절차|방법|규모)")
UA = "kr-grant-ingest/0.1 (+https://github.com/aeterkhan/kr-grant-ingest)"
TIMEOUT = 15
DELAY = 0.4
MAX_HTML = 5 * 1024 * 1024
MAX_FILE = 80 * 1024 * 1024
MIN_BODY = 300
MIN_STRUCTURED = 200
MAX_IMAGES = 8
BLOCK_TAGS = ["p", "div", "li", "ul", "ol", "tr", "table", "section", "h1", "h2", "h3", "h4", "h5", "h6", "dt", "dd"]


ROBOTS = RobotsChecker(user_agent=UA)


class Blocked(Exception):
    pass


def is_public_address(address):
    """True only for globally routable addresses (not private, loopback, link-local, metadata, reserved)."""
    try:
        ip = ipaddress.ip_address(address.split("%")[0])
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    return ip.is_global and not ip.is_multicast


def assert_public_host(host, resolver=socket.getaddrinfo):
    """Resolve the host and refuse it unless every address is public (SSRF guard)."""
    try:
        infos = resolver(host, None)
    except OSError:
        raise Blocked(f"DNS lookup failed: {host}")
    addresses = {info[4][0] for info in infos}
    if not addresses or not all(is_public_address(a) for a in addresses):
        raise Blocked(f"{host} resolves to a non-public address")


def safe_url(source, url):
    """Return the https URL when it is on the source's allowlist; an http original is upgraded to https."""
    parts = urllib.parse.urlsplit(str(url).strip())
    hosts = ALLOWED_HOSTS.get(source)
    if not hosts:
        raise Blocked(f"unknown source: {source}")
    if parts.scheme not in ("http", "https"):
        raise Blocked(f"scheme not allowed: {parts.scheme or 'none'}")
    try:
        port = parts.port
    except ValueError:
        raise Blocked("invalid port")
    if parts.username or parts.password or port not in (None, 80, 443):
        raise Blocked("credentials or non-standard port")
    host = (parts.hostname or "").lower()
    if host not in hosts:
        raise Blocked(f"host not on allowlist: {host}")
    quote = lambda s: urllib.parse.quote(s, safe="!#$%&'()*+,/:;=?@[]~-._")
    return urllib.parse.urlunsplit(("https", host, quote(parts.path), quote(parts.query), ""))


def check_network_policy(source, url):
    """Opt-in gate, public-address check and robots.txt: required before any network request."""
    if not opt_in_enabled(source):
        raise Blocked(f"{source} is disabled by default; set KRGI_ENABLE_{source.upper()}=1 after reading its terms of use")
    host = urllib.parse.urlsplit(url).hostname or ""
    assert_public_host(host)
    if not ROBOTS.allowed(url):
        raise Blocked(f"blocked by robots.txt: {url}")


class GuardedRedirect(urllib.request.HTTPRedirectHandler):
    max_redirections = 3

    def __init__(self, source):
        self.source = source

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        target = safe_url(self.source, newurl)
        check_network_policy(self.source, target)
        return super().redirect_request(req, fp, code, msg, headers, target)


def fetch(source, url, limit):
    opener = urllib.request.build_opener(GuardedRedirect(source), urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
    target = safe_url(source, url)
    check_network_policy(source, target)
    request = urllib.request.Request(target, headers={"User-Agent": UA})
    try:
        with opener.open(request, timeout=TIMEOUT) as response:
            data = response.read(limit + 1)
            if len(data) > limit:
                raise Blocked("response too large")
            return data, response.headers, response.geturl()
    finally:
        time.sleep(max(DELAY, min(ROBOTS.delay_for(target) or 0, 10)))


def node_text(node):
    from bs4 import NavigableString

    for text in list(node.find_all(string=True)):
        if type(text) is NavigableString:
            text.replace_with(NavigableString(re.sub(r"\s+", " ", text)))
        else:  # comments etc.
            text.extract()
    for br in node.find_all("br"):
        br.replace_with("\n")
    for cell in node.find_all(["td", "th"]):
        cell.append(" ")
    for tag in node.find_all(BLOCK_TAGS):
        tag.insert(0, "\n")
        tag.append("\n")
    lines = (re.sub(r"[ \t\xa0​]+", " ", line).strip() for line in node.get_text("").split("\n"))
    return "\n".join(line for line in lines if line)


def compact_len(text):
    return len(re.sub(r"\s", "", text or ""))


def is_meaningful(text, summary=""):
    """A body that is only about as long as the API summary does not count as the announcement body."""
    size, base = compact_len(text), compact_len(summary)
    if size >= max(MIN_BODY, int(base * 1.5)):
        return True
    return size >= MIN_STRUCTURED and size > base * 1.2 and len(set(MARKERS.findall(text))) >= 3


def parse(source, html, url, summary=""):
    from bs4 import BeautifulSoup

    out = {"ok": True, "source": source, "url": url, "text": "", "chars": 0, "meaningful": False, "attachments": [], "images": []}
    rule = RULES.get(source)
    if not rule:
        return out
    soup = BeautifulSoup(html, "html.parser")
    for tag in soup(["script", "style", "noscript", "nav", "header", "footer", "form", "iframe"]):
        # Some pages (KOCCA) put the body inside a <form>: only unwrap the form, keep its content.
        if tag.name == "form":
            tag.unwrap()
        else:
            tag.decompose()
    for selector in rule["drop"]:
        for tag in soup.select(selector):
            tag.decompose()

    seen = set()
    for scope in soup.select(rule["scope"])[:1]:
        for link in scope.select("a[href]"):
            href = link.get("href", "").strip()
            label = link.select_one(".dwnname") or link
            name = re.sub(r"\s+", " ", label.get_text(" ", strip=True))
            try:
                full = safe_url(source, urllib.parse.urljoin(url, href))
            except (Blocked, ValueError):
                continue
            if not FILE_EXT.search(name):
                path_name = urllib.parse.unquote(urllib.parse.urlsplit(full).path.rsplit("/", 1)[-1])
                if not FILE_EXT.search(path_name):
                    continue
                name = path_name
            if full not in seen:
                seen.add(full)
                out["attachments"].append({"name": name, "url": full})

    body = soup.select_one(rule["body"])
    if body is None:
        return out
    for image in body.select("img[src]"):
        src = image.get("src", "").strip()
        if "emoticon" in src or src.startswith("data:"):
            continue
        try:
            full = safe_url(source, urllib.parse.urljoin(url, src))
        except (Blocked, ValueError):
            continue
        if full not in out["images"]:
            out["images"].append(full)
    out["images"] = out["images"][:MAX_IMAGES]
    out["text"] = node_text(body)
    out["chars"] = compact_len(out["text"])
    out["meaningful"] = is_meaningful(out["text"], summary)
    return out


def sniff_extension(data):
    if data.startswith(b"\x89PNG"):
        return ".png"
    if data.startswith(b"\xff\xd8\xff"):
        return ".jpg"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return ".webp"
    return None


def run(options):
    source = options.get("source", "").lower()
    if "download" in options:
        data, _, final = fetch(source, options["download"], MAX_FILE)
        if re.match(rb"\s*<(?:!doctype html|html)\b", data[:200], re.I):
            return {"ok": False, "error": "HTML response instead of a file", "errorCode": "html-response"}
        with open(options["out"], "wb") as f:
            f.write(data)
        return {"ok": True, "url": final, "bytes": len(data), "sniffed": sniff_extension(data)}
    url = options.get("url", "")
    if "html-file" in options:
        with open(options["html-file"], "rb") as f:
            html = f.read()
        return parse(source, html.decode("utf-8", "replace"), safe_url(source, url), options.get("summary", ""))
    if source not in RULES:
        safe_url(source, url)
        return parse(source, "", url)
    data, headers, final = fetch(source, url, MAX_HTML)
    charset = headers.get_content_charset() or "utf-8"
    result = parse(source, data.decode(charset, "replace"), final, options.get("summary", ""))
    if "html-out" in options:
        with open(options["html-out"], "wb") as f:
            f.write(data)
    return result


def main(argv):
    options = dict(a[2:].split("=", 1) for a in argv if a.startswith("--") and "=" in a)
    try:
        out = run(options)
    except Blocked as e:
        out = {"ok": False, "errorCode": "blocked", "error": str(e)}
    except urllib.error.HTTPError as e:
        out = {"ok": False, "errorCode": f"http-{e.code}", "httpStatus": e.code, "error": str(e)[:160]}
    except ImportError as e:
        out = {"ok": False, "errorCode": "no-bs4", "error": str(e)[:160]}
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        out = {"ok": False, "errorCode": "net-fail", "error": str(e)[:160]}
    except Exception as e:  # noqa: BLE001 - any failure is reported as JSON
        out = {"ok": False, "errorCode": "error", "error": f"{type(e).__name__}: {e}"[:160]}
    print(json.dumps(out, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
