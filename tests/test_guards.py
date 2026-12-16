"""Offline unit tests for python/robots.py and the SSRF helpers of python/fetch_detail_pages.py."""
import os
import sys
import unittest
import urllib.error

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "python"))

import fetch_detail_pages as fdp  # noqa: E402
import robots  # noqa: E402

TXT = """
# comment
User-agent: *
Disallow: /private/
Disallow: /search
Allow: /private/public.html
Crawl-delay: 2

User-agent: kr-grant-ingest
Disallow: /only-us/
Allow: /

User-agent: BadBot
Disallow: /
"""


class RobotsParserTest(unittest.TestCase):
    def test_own_group_applies_exclusively(self):
        parsed = robots.parse_robots(TXT)
        self.assertFalse(robots.is_allowed(parsed, "/only-us/x", "kr-grant-ingest"))
        self.assertTrue(robots.is_allowed(parsed, "/private/secret", "kr-grant-ingest"))

    def test_star_group_longest_match_allow_wins_ties(self):
        parsed = robots.parse_robots(TXT)
        self.assertFalse(robots.is_allowed(parsed, "/private/x", "other"))
        self.assertTrue(robots.is_allowed(parsed, "/private/public.html", "other"))
        self.assertFalse(robots.is_allowed(parsed, "/search?q=1", "other"))
        self.assertTrue(robots.is_allowed(parsed, "/about", "other"))
        self.assertFalse(robots.is_allowed(parsed, "/x", "badbot"))

    def test_wildcards_and_empty_disallow(self):
        parsed = robots.parse_robots("User-agent: *\nDisallow: /*.pdf$\nDisallow: /tmp*/cache\n\nUser-agent: open\nDisallow:\n")
        self.assertFalse(robots.is_allowed(parsed, "/a/b.pdf", "x"))
        self.assertTrue(robots.is_allowed(parsed, "/a/b.pdf?x=1", "x"))
        self.assertFalse(robots.is_allowed(parsed, "/tmp123/cache", "x"))
        self.assertTrue(robots.is_allowed(parsed, "/anything", "open"))

    def test_crawl_delay_and_empty_file(self):
        parsed = robots.parse_robots("User-agent: a\nUser-agent: kr-grant-ingest\nDisallow: /x\nCrawl-delay: 5\n")
        self.assertEqual(robots.crawl_delay(parsed, "kr-grant-ingest"), 5)
        self.assertTrue(robots.is_allowed(robots.parse_robots(""), "/x"))


class FakeOpener:
    def __init__(self, behaviour):
        self.behaviour = behaviour
        self.calls = 0

    def open(self, request, timeout=None):
        self.calls += 1
        result = self.behaviour(request)
        if isinstance(result, Exception):
            raise result
        return result


class FakeResponse:
    def __init__(self, text):
        self.text = text

    def read(self, n=-1):
        return self.text.encode()

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class RobotsCheckerTest(unittest.TestCase):
    def test_cached_per_origin(self):
        opener = FakeOpener(lambda r: FakeResponse("User-agent: *\nDisallow: /no"))
        checker = robots.RobotsChecker(opener=opener)
        self.assertFalse(checker.allowed("https://example.test/no/x"))
        self.assertTrue(checker.allowed("https://example.test/yes"))
        self.assertEqual(opener.calls, 1)

    def test_4xx_allows_5xx_and_network_errors_disallow(self):
        def http_error(code):
            return urllib.error.HTTPError("https://a.test/robots.txt", code, "x", {}, None)

        self.assertTrue(robots.RobotsChecker(opener=FakeOpener(lambda r: http_error(404))).allowed("https://a.test/x"))
        self.assertFalse(robots.RobotsChecker(opener=FakeOpener(lambda r: http_error(503))).allowed("https://a.test/x"))
        self.assertFalse(robots.RobotsChecker(opener=FakeOpener(lambda r: urllib.error.URLError("down"))).allowed("https://a.test/x"))


class PublicAddressTest(unittest.TestCase):
    def test_non_public_addresses_are_refused(self):
        for ip in ["127.0.0.1", "10.0.0.1", "169.254.169.254", "192.168.1.1", "172.16.0.9", "::1", "fe80::1", "fd00:ec2::254", "::ffff:127.0.0.1", "0.0.0.0", "100.64.0.1"]:
            self.assertFalse(fdp.is_public_address(ip), ip)

    def test_public_addresses_pass(self):
        for ip in ["8.8.8.8", "93.184.216.34", "2606:4700:4700::1111"]:
            self.assertTrue(fdp.is_public_address(ip), ip)

    def test_host_resolving_to_private_is_blocked(self):
        resolver = lambda host, port: [(2, 1, 6, "", ("93.184.216.34", 0)), (2, 1, 6, "", ("127.0.0.1", 0))]
        with self.assertRaises(fdp.Blocked):
            fdp.assert_public_host("ccei.creativekorea.or.kr", resolver=resolver)
        fdp.assert_public_host("ccei.creativekorea.or.kr", resolver=lambda h, p: [(2, 1, 6, "", ("93.184.216.34", 0))])


class AllowlistTest(unittest.TestCase):
    def test_hosts_loaded_from_config(self):
        self.assertIn("ccei.creativekorea.or.kr", fdp.ALLOWED_HOSTS["ccei"])
        self.assertIn("www.kocca.kr", fdp.ALLOWED_HOSTS["kocca"])

    def test_safe_url_rules(self):
        self.assertEqual(fdp.safe_url("kocca", "http://www.kocca.kr/a?b=1"), "https://www.kocca.kr/a?b=1")
        for url in ["file:///etc/passwd", "https://127.0.0.1/", "https://www.kocca.kr.evil.com/", "https://u@www.kocca.kr/", "https://www.kocca.kr:8443/"]:
            with self.assertRaises(fdp.Blocked, msg=url):
                fdp.safe_url("kocca", url)

    def test_opt_in_sources_are_off_by_default(self):
        self.assertFalse(fdp.opt_in_enabled("startuprecipe", env={}))
        self.assertFalse(fdp.opt_in_enabled("s2bridge", env={}))
        self.assertTrue(fdp.opt_in_enabled("startuprecipe", env={"KRGI_ENABLE_STARTUPRECIPE": "1"}))
        self.assertTrue(fdp.opt_in_enabled("ccei", env={}))
        with self.assertRaises(fdp.Blocked):
            fdp.check_network_policy("startuprecipe", "https://startuprecipe.co.kr/x")


if __name__ == "__main__":
    unittest.main()
