"""Relay and serving tests for bling-proxy.py, against a fake upstream that echoes requests.

Covers what matters when the viewer runs behind a reverse proxy under a path (e.g.
/blink/ behind Apache with basic auth): the basic auth and X-Forwarded-* headers never
reach Blink, Blink's token travels as X-Blink-Authorization, a merged "https:/" still
relays, and redirects carry X-Forwarded-Prefix. Also /version. No network needed.

    python3 -m unittest discover tests
"""
import http.client
import importlib.util
import json
import os
import re
import shutil
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from functools import partial
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

spec = importlib.util.spec_from_file_location("bling_proxy", os.path.join(ROOT, "bling-proxy.py"))
bp = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bp)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


NO_REDIRECT = urllib.request.build_opener(_NoRedirect)


class EchoHandler(BaseHTTPRequestHandler):
    """Answers with the request's path and headers; /redirect redirects."""

    def do_GET(self):
        if self.path == "/redirect":
            self.send_response(302)
            self.send_header("Location", "https://rest-u011.immedia-semi.com/elsewhere")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if self.path == "/folded":
            self.wfile.write(b"HTTP/1.1 200 OK\r\nX-Folded: one\r\n two\r\n"
                             b"Content-Length: 0\r\n\r\n")
            return
        if self.path == "/html":
            data = b"<script>alert(1)</script>"
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        data = json.dumps({"path": self.path, "headers": dict(self.headers.items())}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        self.do_GET()

    def log_message(self, *a):
        pass


class RelayTest(unittest.TestCase):
    def setUp(self):
        self.upstream = ThreadingHTTPServer(("127.0.0.1", 0), EchoHandler)
        self.upstream_url = f"http://127.0.0.1:{self.upstream.server_address[1]}"
        threading.Thread(target=self.upstream.serve_forever, daemon=True).start()

        self.saved_host = bp.ALLOWED_HOST
        schemes = mock.patch.object(bp, "RELAY_SCHEMES", {"http"})  # the fake upstream has no TLS
        schemes.start()
        self.addCleanup(schemes.stop)
        bp.ALLOWED_HOST = re.compile(r"^127\.0\.0\.1$")
        bp.Handler.log_message = lambda *a: None
        self.root = None
        self.start_proxy(ROOT)

    def start_proxy(self, root):
        self.proxy = ThreadingHTTPServer(("127.0.0.1", 0), partial(bp.Handler, directory=root))
        self.base = f"http://127.0.0.1:{self.proxy.server_address[1]}"
        threading.Thread(target=self.proxy.serve_forever, daemon=True).start()

    def tearDown(self):
        for server in (self.proxy, self.upstream):
            server.shutdown()
            server.server_close()
        bp.ALLOWED_HOST = self.saved_host
        if self.root:
            shutil.rmtree(self.root)

    def get(self, path, headers=None):
        req = urllib.request.Request(self.base + path, headers=headers or {})
        try:
            with NO_REDIRECT.open(req, timeout=10) as r:
                return r.status, r.headers, r.read()
        except urllib.error.HTTPError as e:
            return e.code, e.headers, e.read()

    def test_token_and_headers_sent_upstream(self):
        status, _, body = self.get("/" + self.upstream_url + "/api/x", {
            "Authorization": "Basic dXNlcjpzaXRlLXBhc3N3b3Jk",  # the reverse proxy's basic auth
            "X-Blink-Authorization": "Bearer blink-token",
            "X-Forwarded-For": "203.0.113.9",
            "X-Forwarded-Prefix": "/blink",
            "X-Other": "kept",
        })
        self.assertEqual(status, 200)
        sent = {k.lower(): v for k, v in json.loads(body)["headers"].items()}
        self.assertEqual(sent["authorization"], "Bearer blink-token")
        self.assertNotIn("x-blink-authorization", sent)
        self.assertFalse([k for k in sent if k.startswith("x-forwarded-")])
        self.assertEqual(sent["x-other"], "kept")

    def test_markup_comes_back_as_plain_text(self):
        status, headers, _ = self.get("/" + self.upstream_url + "/html")
        self.assertEqual(status, 200)
        self.assertEqual(headers["Content-Type"], "text/plain; charset=utf-8")
        _, headers, _ = self.get("/" + self.upstream_url + "/api/x")
        self.assertEqual(headers["Content-Type"], "application/json")

    def test_header_with_a_line_break_is_dropped(self):
        status, headers, _ = self.get("/" + self.upstream_url + "/folded")
        self.assertEqual(status, 200)
        self.assertIsNone(headers["X-Folded"])

    def post_length(self, path, length, body=b""):
        """The status for a POST that says it is this long."""
        conn = http.client.HTTPConnection(*self.proxy.server_address, timeout=10)
        try:
            conn.putrequest("POST", path)
            conn.putheader("Content-Length", str(length))
            conn.endheaders(body)
            return conn.getresponse().status
        finally:
            conn.close()

    def test_folders_are_not_listed(self):
        self.assertEqual(self.get("/js/")[0], 404)
        self.assertEqual(self.get("/js/main.js")[0], 200)
        self.assertEqual(self.get("/")[0], 200)

    def test_http_is_not_relayed(self):
        with mock.patch.object(bp, "RELAY_SCHEMES", {"https"}), mock.patch.object(bp.opener, "open") as sent:
            for path in ("/http://127.0.0.1/api/x", "/http:/127.0.0.1/api/x"):
                self.assertEqual(self.get(path, {"X-Blink-Authorization": "Bearer t"})[0], 403)
            sent.assert_not_called()

    def test_other_sites_may_not_use_it(self):
        _, headers, _ = self.get("/" + self.upstream_url + "/api/x", {"Origin": "https://example.com"})
        self.assertEqual([h for h in headers if h.lower().startswith("access-control-")], [])
        req = urllib.request.Request(self.base + "/" + self.upstream_url + "/api/x", method="OPTIONS")
        with self.assertRaises(urllib.error.HTTPError) as e:
            urllib.request.urlopen(req, timeout=10)
        self.assertEqual(e.exception.code, 501)
        e.exception.close()

    def test_request_size_limits(self):
        for path, limit in (("/auth/refresh", bp.MAX_JSON), ("/" + self.upstream_url + "/x", bp.MAX_RELAY)):
            self.assertEqual(self.post_length(path, limit + 1), 413, path)
            self.assertEqual(self.post_length(path, -1), 400, path)
            self.assertEqual(self.post_length(path, "x"), 400, path)
        self.assertEqual(self.post_length("/auth/refresh", 2, b"[]"), 400)
        self.assertEqual(self.post_length("/" + self.upstream_url + "/x", 2, b"{}"), 200)

    def test_basic_auth_alone_is_not_sent_upstream(self):
        status, _, body = self.get("/" + self.upstream_url + "/api/x",
                                   {"Authorization": "Basic dXNlcjpzaXRlLXBhc3N3b3Jk"})
        self.assertEqual(status, 200)
        sent = {k.lower() for k in json.loads(body)["headers"]}
        self.assertNotIn("authorization", sent)

    def test_media_delete_logs_the_ids(self):
        logged = []
        bp.Handler.log_message = lambda self, fmt, *a: logged.append(fmt % a)
        body = b'{"media_list":[7721445458609495821,7721448770531987149]}'
        req = urllib.request.Request(self.base + "/" + self.upstream_url + "/api/v1/accounts/1/media/delete",
                                     data=body, headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=10) as r:
            self.assertEqual(r.status, 200)
        self.assertIn("  deleted media: 7721445458609495821,7721448770531987149", logged)

    def test_merged_slashes_still_relay(self):
        status, _, body = self.get("/" + self.upstream_url.replace("://", ":/") + "/api/x")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["path"], "/api/x")

    def test_redirect_carries_forwarded_prefix(self):
        status, headers, _ = self.get("/" + self.upstream_url + "/redirect",
                                      {"X-Forwarded-Prefix": "/blink/"})
        self.assertEqual(status, 302)
        self.assertEqual(headers["Location"], "/blink/https://rest-u011.immedia-semi.com/elsewhere")

    def test_redirect_without_prefix(self):
        _, headers, _ = self.get("/" + self.upstream_url + "/redirect")
        self.assertEqual(headers["Location"], "/https://rest-u011.immedia-semi.com/elsewhere")

    def test_bad_forwarded_prefix_is_ignored(self):
        _, headers, _ = self.get("/" + self.upstream_url + "/redirect",
                                 {"X-Forwarded-Prefix": "//evil.example"})
        self.assertEqual(headers["Location"], "/https://rest-u011.immedia-semi.com/elsewhere")

    def test_version_from_file(self):
        self.proxy.shutdown()
        self.proxy.server_close()
        self.root = tempfile.mkdtemp(prefix="bling-relay-test-")
        with open(os.path.join(self.root, "VERSION"), "w") as f:
            f.write("abc1234\n")
        self.start_proxy(self.root)
        status, headers, body = self.get("/version")
        self.assertEqual((status, body), (200, b"abc1234"))
        self.assertEqual(headers["Cache-Control"], "no-store")

    def test_labels(self):
        self.assertEqual(self.get("/labels")[::2], (200, b"{}"))
        path = os.path.join(tempfile.mkdtemp(prefix="bling-labels-test-"), "labels.json")
        self.addCleanup(shutil.rmtree, os.path.dirname(path))
        self.addCleanup(setattr, bp, "LABELS_FILE", None)
        bp.LABELS_FILE = path
        for text, labels in (("{", {}), ("[]", {}), ('{"1/Door/t": {"label": "Deer"}}', {"1/Door/t": {"label": "Deer"}})):
            with open(path, "w") as f:
                f.write(text)
            status, headers, body = self.get("/labels")
            self.assertEqual((status, json.loads(body)), (200, labels))
            self.assertEqual(headers["Cache-Control"], "no-store")

    def test_viewer_files_are_revalidated(self):
        status, headers, _ = self.get("/index.html")
        self.assertEqual(status, 200)
        self.assertEqual(headers["Cache-Control"], "no-cache")
        status, headers, _ = self.get("/index.html", {"If-Modified-Since": headers["Last-Modified"]})
        self.assertEqual(status, 304)
        self.assertEqual(headers["Cache-Control"], "no-cache")
        _, headers, _ = self.get("/version")
        self.assertEqual(headers.get_all("Cache-Control"), ["no-store"])

    def test_version_from_git(self):
        status, _, body = self.get("/version")
        self.assertEqual(status, 200)
        if shutil.which("git") and os.path.isdir(os.path.join(ROOT, ".git")) \
                and not os.path.exists(os.path.join(ROOT, "VERSION")):
            self.assertRegex(body.decode(), r"^[0-9a-f]{7,}$")


if __name__ == "__main__":
    unittest.main()
