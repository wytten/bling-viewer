"""Live view tests for bling-proxy.py, run against a fake Blink "immis" stream server.

No network or Blink account needed; requires ffmpeg and openssl on PATH.

    python3 -m unittest discover tests
"""
import importlib.util
import json
import os
import shutil
import socket
import ssl
import subprocess
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from functools import partial
from http.server import ThreadingHTTPServer
from unittest import mock
from urllib.parse import urlsplit

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TS_SECONDS = 8

spec = importlib.util.spec_from_file_location("bling_proxy", os.path.join(ROOT, "bling-proxy.py"))
bp = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bp)


class FakeImmisServer(threading.Thread):
    """Accept one TLS client, record its auth header, then stream test.ts as immis packets."""

    def __init__(self, workdir):
        super().__init__(daemon=True)
        self.ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        self.ctx.load_cert_chain(os.path.join(workdir, "cert.pem"), os.path.join(workdir, "key.pem"))
        with open(os.path.join(workdir, "test.ts"), "rb") as f:
            self.data = f.read()
        self.sock = socket.create_server(("127.0.0.1", 0))
        self.port = self.sock.getsockname()[1]
        self.header = b""
        self.keepalives = 0
        self.stats = 0
        self.closed = threading.Event()

    def run(self):
        conn, _ = self.sock.accept()
        s = self.ctx.wrap_socket(conn, server_side=True)
        while len(self.header) < 122:
            self.header += s.recv(122 - len(self.header))
        threading.Thread(target=self.read_client, args=(s,), daemon=True).start()
        try:
            # A non-video packet first; the proxy must skip it.
            s.sendall(b"\x01" + (0).to_bytes(4, "big") + (5).to_bytes(4, "big") + b"junk!")
            chunk = 188 * 7
            delay = TS_SECONDS / (len(self.data) / chunk)  # roughly real time
            for seq, i in enumerate(range(0, len(self.data), chunk), 1):
                p = self.data[i:i + chunk]
                s.sendall(b"\x00" + seq.to_bytes(4, "big") + len(p).to_bytes(4, "big") + p)
                time.sleep(delay)
        except OSError:
            pass  # proxy hung up
        finally:
            self.closed.wait(5)
            s.close()
            self.sock.close()

    def read_client(self, s):
        try:
            while True:
                b = s.recv(4096)
                if not b:
                    break
                self.keepalives += b.count(b"\x0a\x00\x00\x00")
                self.stats += b.count(b"\x12\x00\x00\x03\xe8")
        except OSError:
            pass
        self.closed.set()


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("openssl"), "needs ffmpeg and openssl")
class LiveViewTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.workdir = tempfile.mkdtemp(prefix="bling-live-test-")
        subprocess.run(["ffmpeg", "-loglevel", "error", "-y",
                        "-f", "lavfi", "-i", "testsrc=size=320x240:rate=15",
                        "-f", "lavfi", "-i", "sine=frequency=440", "-t", str(TS_SECONDS),
                        "-c:v", "libx264", "-g", "15", "-c:a", "aac", "-f", "mpegts",
                        os.path.join(cls.workdir, "test.ts")], check=True)
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                        "-subj", "/CN=localhost",
                        "-keyout", os.path.join(cls.workdir, "key.pem"),
                        "-out", os.path.join(cls.workdir, "cert.pem")],
                       check=True, capture_output=True)
        bp.Handler.log_message = lambda *a: None  # keep test output quiet
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), partial(bp.Handler, directory=ROOT))
        cls.base = f"http://127.0.0.1:{cls.httpd.server_address[1]}"
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        shutil.rmtree(cls.workdir, ignore_errors=True)

    def setUp(self):
        self.idle = bp.LIVE_IDLE
        # The fake server is on 127.0.0.1, which the proxy refuses, and there is no Blink to ask
        self.live_address = bp.live_address
        for name, fake in (("live_address", lambda target: (target.hostname, target.port)),
                           ("check_token", lambda token: None)):
            patch = mock.patch.object(bp, name, fake)
            patch.start()
            self.addCleanup(patch.stop)

    def tearDown(self):
        bp.LIVE_IDLE = self.idle
        for stream in list(bp.streams.values()):
            stream.stop()

    def post(self, path, body):
        req = urllib.request.Request(self.base + path, data=json.dumps(body).encode(),
                                     headers={"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=40) as r:
                return r.status, json.loads(r.read())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read())

    def get(self, path):
        try:
            with urllib.request.urlopen(self.base + path, timeout=10) as r:
                return r.status, r.headers.get("Content-Type"), r.read()
        except urllib.error.HTTPError as e:
            return e.code, None, b""

    def start_request(self, fake, **overrides):
        body = {"camera_id": 555, "network_id": 1, "serial": "G8T1ABCDEF",
                "server": f"immis://127.0.0.1:{fake.port}/CONN1234567890__IMDS_x?client_id=42",
                "command_id": None, "polling_interval": 15, "token": "x", "region": "u022",
                "liveview_token": "LVTOKEN123"}
        body.update(overrides)
        return body

    def wait_for(self, cond, timeout=10):
        deadline = time.time() + timeout
        while time.time() < deadline:
            if cond():
                return True
            time.sleep(0.1)
        return False

    def test_auth_header_layout(self):
        h = bp.immis_auth_header("G8T1ABCDEF", "42", "CONN1234567890")
        self.assertEqual(len(h), 122)
        self.assertEqual(h[:4], b"\x00\x00\x00\x28")
        self.assertEqual(h[4:8], (16).to_bytes(4, "big"))
        self.assertEqual(h[8:24].rstrip(b"\0"), b"G8T1ABCDEF")
        self.assertEqual(int.from_bytes(h[24:28], "big"), 42)
        self.assertEqual(h[28:30], b"\x01\x08")
        self.assertEqual(h[30:34], (64).to_bytes(4, "big"))
        self.assertEqual(h[34:98], bytes(64))
        self.assertEqual(h[102:118].rstrip(b"\0"), b"CONN1234567890")
        self.assertEqual(h[118:], b"\x00\x00\x00\x01")

    def test_auth_header_carries_liveview_token(self):
        h = bp.immis_auth_header("G8T1ABCDEF", "42", "CONN1234567890", "LVTOKEN123")
        self.assertEqual(len(h), 122)
        self.assertEqual(h[30:34], (64).to_bytes(4, "big"))
        self.assertEqual(h[34:98], b"LVTOKEN123".ljust(64, b"\0"))
        self.assertEqual(h[98:102], (16).to_bytes(4, "big"))

    def test_stream_to_hls_and_stop(self):
        fake = FakeImmisServer(self.workdir)
        fake.start()
        status, resp = self.post("/live/start", self.start_request(fake))
        self.assertEqual(status, 200, resp)
        sid = resp["stream"]
        self.assertGreaterEqual(len(sid), 20)
        self.assertEqual(resp, {"camera_id": 555, "stream": sid, "url": f"live/{sid}/index.m3u8"})

        # The proxy authenticated the way Blink expects.
        self.assertEqual(fake.header, bp.immis_auth_header("G8T1ABCDEF", "42", "CONN1234567890", "LVTOKEN123"))

        # A playable HLS stream appears.
        segments = []

        def have_segments():
            status, ctype, body = self.get("/" + resp["url"])
            segments[:] = [l for l in body.decode().splitlines() if l and not l.startswith("#")]
            return status == 200 and len(segments) >= 2

        self.assertTrue(self.wait_for(have_segments), "no HLS segments produced")
        status, ctype, seg = self.get(f"/live/{sid}/{segments[-1]}")
        self.assertEqual((status, ctype), (200, "video/mp2t"))
        self.assertEqual(seg[:1], b"\x47")
        if shutil.which("ffprobe"):
            probe = subprocess.run(["ffprobe", "-loglevel", "error", "-show_entries",
                                    "stream=codec_name", "-of", "csv=p=0", "-"],
                                   input=seg, capture_output=True, check=True)
            self.assertEqual(set(probe.stdout.decode().split()), {"aac", "h264"})

        # Keep-alive and latency packets were sent.
        self.assertTrue(self.wait_for(lambda: fake.keepalives >= 1 and fake.stats >= 2))

        # Knowing the camera's id is not enough to watch or stop it.
        self.assertEqual(self.get("/live/555/index.m3u8")[0], 404)
        self.assertEqual(self.post("/live/stop", {"camera_id": 555}), (200, {"stopped": False}))
        self.assertIn(sid, bp.streams)

        stream = bp.streams[sid]
        self.assertEqual(self.post("/live/stop", {"stream": sid}), (200, {"stopped": True}))
        self.assertNotIn(sid, bp.streams)
        self.assertFalse(os.path.exists(stream.dir))
        self.assertIsNotNone(stream.ffmpeg.poll(), "ffmpeg still running")
        self.assertTrue(fake.closed.wait(5), "stream connection not closed")
        self.assertEqual(self.get("/" + resp["url"])[0], 404)

    def poll_with(self, replies):
        """Run LiveStream.poll against these replies (status, body), or None for no connection;
        returns how many polls it made before ending the stream."""
        stream = object.__new__(bp.LiveStream)
        stream.base, stream.network_id, stream.command_id = "https://x", "1", 7
        stream.token, stream.poll_every = "x", 0
        stream.stop_event = threading.Event()
        stream.stop = stream.stop_event.set
        calls = []

        def fetch(op, url, data=None, headers=None, method=None):
            calls.append(url)
            if url.endswith("/done/"):
                return 200, {}, b"{}"
            reply = replies[len(calls) - 1]
            if reply is None:
                raise bp.ApiError("Cannot reach Blink", 502)
            return reply[0], {}, reply[1]
        real, bp.fetch = bp.fetch, fetch
        try:
            stream.poll()
        finally:
            bp.fetch = real
        self.assertTrue(stream.stop_event.is_set())
        self.assertTrue(calls[-1].endswith("/command/7/done/"))
        return len(calls) - 1

    def test_poll_outlasts_passing_failures(self):
        running = (200, b'{"commands": [{"id": 7, "state_condition": "running"}]}')
        done = (200, b'{"commands": [{"id": 7, "state_condition": "done"}]}')
        self.assertEqual(self.poll_with([running, done]), 2)
        self.assertEqual(self.poll_with([(503, b""), None, running, (200, b"null"), (500, b"{}"), done]), 6)
        self.assertEqual(self.poll_with([running, None, (503, b""), None]), 4)  # three in a row

    def test_same_camera_twice_is_two_streams(self):
        """Another request for a camera leaves the stream already showing alone."""
        started = []
        for _ in range(2):
            fake = FakeImmisServer(self.workdir)
            fake.start()
            status, resp = self.post("/live/start", self.start_request(fake))
            self.assertEqual(status, 200, resp)
            started.append(resp["stream"])
        self.assertNotEqual(*started)
        self.assertEqual(set(started), set(bp.streams))

    def test_idle_stream_stops(self):
        bp.LIVE_IDLE = 2
        fake = FakeImmisServer(self.workdir)
        fake.start()
        status, resp = self.post("/live/start", self.start_request(fake))
        self.assertEqual(status, 200, resp)
        stream = bp.streams[resp["stream"]]
        self.assertTrue(self.wait_for(lambda: stream.stop_event.is_set(), timeout=8),
                        "idle stream kept running")
        self.assertTrue(self.wait_for(lambda: not os.path.exists(stream.dir)), "temp dir not removed")

    def test_rejects_bad_requests(self):
        fake = FakeImmisServer(self.workdir)  # never started; requests are rejected before connecting
        status, resp = self.post("/live/start", self.start_request(fake, server="https://example.com/x"))
        self.assertEqual(status, 502)
        self.assertIn("Unsupported live view server", resp["message"])
        status, resp = self.post("/live/start", self.start_request(fake, serial=""))
        self.assertEqual(status, 400)
        status, resp = self.post("/live/start", {"camera_id": 555})
        self.assertEqual(status, 400)
        fake.sock.close()

    def address_of(self, server, resolved=None):
        info = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, 443)) for ip in resolved or []]
        with mock.patch.object(bp.socket, "getaddrinfo", return_value=info) if resolved else mock.MagicMock():
            return self.live_address(urlsplit(server))

    def test_only_public_servers(self):
        self.assertEqual(self.address_of("immis://8.8.8.8/c"), ("8.8.8.8", 443))
        self.assertEqual(self.address_of("immis://8.8.8.8:443/c"), ("8.8.8.8", 443))
        self.assertEqual(self.address_of("immis://live.example/c", ["8.8.8.8"]), ("8.8.8.8", 443))
        for server in ("127.0.0.1", "127.1", "localhost", "0.0.0.0", "192.168.0.1", "10.0.0.1", "172.16.0.1",
                       "169.254.169.254", "100.64.0.1", "224.0.0.1", "[::1]", "[::ffff:127.0.0.1]",
                       "[::ffff:192.168.0.1]", "[fe80::1]", "[fd00::1]", "8.8.8.8:22", "8.8.8.8:99999"):
            with self.subTest(server), self.assertRaises(bp.ApiError) as e:
                self.address_of(f"immis://{server}/c")
            self.assertEqual(str(e.exception), "Live view server not allowed")
        for ips in (["192.168.0.1"], ["8.8.8.8", "127.0.0.1"]):  # a public name for a private address
            with self.subTest(ips), self.assertRaises(bp.ApiError):
                self.address_of("immis://live.example/c", ips)

    def test_refused_before_anything_starts(self):
        with mock.patch.object(bp, "live_address", self.live_address), \
                mock.patch.object(bp.subprocess, "Popen") as popen:
            status, resp = self.post("/live/start", self.start_request(mock.Mock(port=443)))
        self.assertEqual((status, resp["message"]), (400, "Live view server not allowed"))
        popen.assert_not_called()
        self.assertEqual(bp.streams, {})

    def test_bad_client_id_starts_nothing(self):
        for client_id in ("x", "-1", str(2 ** 32)):
            server = f"immis://127.0.0.1:1/c?client_id={client_id}"
            with self.subTest(client_id), mock.patch.object(bp.subprocess, "Popen") as popen:
                status, _ = self.post("/live/start", self.start_request(mock.Mock(port=1), server=server))
                self.assertEqual(status, 400)
                popen.assert_not_called()
                self.assertEqual(bp.streams, {})

    def test_failed_start_leaves_nothing_behind(self):
        made, init = [], bp.LiveStream.__init__

        def record(stream, req):
            init(stream, req)
            made.append(stream)
        for error in (ValueError("odd"), OSError("no route"), RuntimeError("bug")):
            with self.subTest(error), mock.patch.object(bp.LiveStream, "__init__", record), \
                    mock.patch.object(bp.socket, "create_connection", side_effect=error):
                with self.assertRaises((bp.ApiError, type(error))):
                    bp.live_start(self.start_request(mock.Mock(port=1)))
            self.assertEqual(bp.streams, {})
            self.assertIsNotNone(made[-1].ffmpeg.poll(), "ffmpeg still running")
            self.assertFalse(os.path.exists(made[-1].dir))

    def test_only_so_many_streams(self):
        with mock.patch.object(bp, "MAX_STREAMS", 2), mock.patch.object(bp.LiveStream, "start"), \
                mock.patch.object(bp.LiveStream, "cleanup", autospec=True,
                                  side_effect=bp.LiveStream.cleanup) as cleanup:
            request = self.start_request(mock.Mock(port=1))
            self.assertEqual([self.post("/live/start", request)[0] for _ in range(3)], [200, 200, 503])
            self.assertEqual(len(bp.streams), 2)
            self.assertFalse(os.path.exists(cleanup.call_args.args[0].dir))
            self.post("/live/stop", {"stream": next(iter(bp.streams))})
            self.assertEqual(self.post("/live/start", request)[0], 200)

    def test_oversized_packet_ends_the_stream(self):
        ours, theirs = socket.socketpair()
        stream = object.__new__(bp.LiveStream)
        stream.sock, stream.ffmpeg, stream.last_access = ours, mock.Mock(), time.time()
        stream.stop_event, stream.ready = threading.Event(), threading.Event()
        stream.stop = stream.stop_event.set
        theirs.sendall(b"\x00" + bytes(4) + (bp.MAX_PACKET + 1).to_bytes(4, "big"))
        pump = threading.Thread(target=stream.pump, daemon=True)
        pump.start()
        pump.join(5)
        self.assertFalse(pump.is_alive())
        self.assertTrue(stream.stop_event.is_set())
        ours.close()
        theirs.close()

    def test_needs_a_token_blink_accepts(self):
        mock.patch.stopall()
        for blink, ours in ((401, 401), (403, 401), (429, 502), (503, 502)):
            with mock.patch.object(bp, "fetch", return_value=(blink, {}, b"")), \
                    mock.patch.object(bp, "LiveStream") as stream:
                status, _ = self.post("/live/start", self.start_request(mock.Mock(port=443)))
            self.assertEqual(status, ours)
            stream.assert_not_called()
        with mock.patch.object(bp, "fetch", return_value=(200, {}, b"{}")) as fetch:
            bp.check_token("x")
        self.assertEqual(fetch.call_args.kwargs["headers"]["Authorization"], "Bearer x")

    def test_live_files_only_from_running_streams(self):
        self.assertEqual(self.get("/live/999/index.m3u8")[0], 404)
        self.assertEqual(self.get("/live/555/..%2f..%2fetc%2fpasswd")[0], 404)
        self.assertEqual(self.get("/live/555/index.txt")[0], 404)


if __name__ == "__main__":
    unittest.main()
