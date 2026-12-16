"""Minimal, dependency-free robots.txt support (same semantics as src/lib/robots.mjs).

Group selection: groups naming our product token apply exclusively, otherwise the `*` groups.
Longest matching rule wins, Allow beats Disallow on a tie, `*` and `$` wildcards are supported.
Fetch failures: 4xx -> allow everything; 5xx / network error -> disallow everything for that host.
API endpoints are exempt by policy: use this only for HTML crawling and file downloads.
"""

import re
import urllib.error
import urllib.parse
import urllib.request

PRODUCT = "kr-grant-ingest"
USER_AGENT = "kr-grant-ingest/0.1 (+https://github.com/aeterkhan/kr-grant-ingest)"
MAX_ROBOTS_BYTES = 500 * 1024


def parse_robots(text):
    groups = []
    current = None
    last_was_agent = False
    for raw in str(text or "").lstrip("﻿").splitlines():
        line = raw.split("#", 1)[0].strip()
        if ":" not in line:
            continue
        field, value = (part.strip() for part in line.split(":", 1))
        field = field.lower()
        if field == "user-agent":
            if current is None or not last_was_agent:
                current = {"agents": [], "rules": [], "crawl_delay": None}
                groups.append(current)
            current["agents"].append(value.lower())
            last_was_agent = True
            continue
        last_was_agent = False
        if current is None:
            continue
        if field in ("allow", "disallow"):
            if value:  # empty Disallow = allow all, empty Allow = no-op
                current["rules"].append({"allow": field == "allow", "path": value})
        elif field == "crawl-delay":
            try:
                delay = float(value)
            except ValueError:
                continue
            if delay >= 0:
                current["crawl_delay"] = delay
    return {"groups": groups}


def _groups_for(parsed, token):
    named = [g for g in parsed["groups"] if token in g["agents"]]
    return named or [g for g in parsed["groups"] if "*" in g["agents"]]


def _pattern(path):
    anchored = path.endswith("$")
    body = path[:-1] if anchored else path
    regex = "".join(".*" if ch == "*" else re.escape(ch) for ch in body)
    return re.compile("^" + regex + ("$" if anchored else ""))


def is_allowed(parsed, path, token=PRODUCT):
    target = path or "/"
    best = None
    for group in _groups_for(parsed, token.lower()):
        for rule in group["rules"]:
            if not _pattern(rule["path"]).match(target):
                continue
            length = len(rule["path"].replace("*", ""))
            if best is None or length > best[0] or (length == best[0] and rule["allow"] and not best[1]):
                best = (length, rule["allow"])
    return True if best is None else best[1]


def crawl_delay(parsed, token=PRODUCT):
    delays = [g["crawl_delay"] for g in _groups_for(parsed, token.lower()) if g["crawl_delay"] is not None]
    return max(delays) if delays else None


ALLOW_ALL = {"groups": []}
DISALLOW_ALL = {"groups": [{"agents": ["*"], "rules": [{"allow": False, "path": "/"}], "crawl_delay": None}]}


class RobotsChecker:
    """Fetches /robots.txt once per origin and caches it for the life of the process."""

    def __init__(self, opener=None, user_agent=USER_AGENT, token=PRODUCT, timeout=10):
        self.opener = opener or urllib.request.build_opener()
        self.user_agent = user_agent
        self.token = token
        self.timeout = timeout
        self.cache = {}

    def _load(self, origin):
        request = urllib.request.Request(origin + "/robots.txt", headers={"User-Agent": self.user_agent})
        try:
            with self.opener.open(request, timeout=self.timeout) as response:
                return parse_robots(response.read(MAX_ROBOTS_BYTES).decode("utf-8", "replace"))
        except urllib.error.HTTPError as e:
            return DISALLOW_ALL if e.code >= 500 else ALLOW_ALL
        except (urllib.error.URLError, TimeoutError, OSError):
            return DISALLOW_ALL

    def rules_for(self, url):
        parts = urllib.parse.urlsplit(url)
        origin = f"{parts.scheme}://{parts.netloc}"
        if origin not in self.cache:
            self.cache[origin] = self._load(origin)
        return self.cache[origin]

    def allowed(self, url):
        parts = urllib.parse.urlsplit(url)
        path = parts.path + (("?" + parts.query) if parts.query else "")
        return is_allowed(self.rules_for(url), path, self.token)

    def delay_for(self, url):
        return crawl_delay(self.rules_for(url), self.token)
