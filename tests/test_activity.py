"""Activity pane tests: the real viewer in headless Chrome against a fake Blink backend.

tests/activity_harness.html loads index.html with tests/fake_blink.js injected, which
answers the app's API calls from canned responses, opens Activity and reports what was
drawn. No network or Blink account needed; requires Google Chrome or Chromium.

    python3 -m unittest discover tests
"""
import html
import importlib.util
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import unittest
from functools import partial
from http.server import ThreadingHTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CHROME = next((shutil.which(c) for c in ("google-chrome", "chromium", "chromium-browser")
               if shutil.which(c)), None)

spec = importlib.util.spec_from_file_location("bling_proxy", os.path.join(ROOT, "bling-proxy.py"))
bp = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bp)


@unittest.skipUnless(CHROME, "needs Google Chrome or Chromium")
class ActivityTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        bp.Handler.log_message = lambda *a: None
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), partial(bp.Handler, directory=ROOT))
        cls.base = f"http://127.0.0.1:{cls.httpd.server_address[1]}"
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()

    def run_activity(self, fixture, action="", mode="", extra="", size="1280,900"):
        profile = tempfile.mkdtemp(prefix="bling-activity-test-")
        try:
            dom = subprocess.run(
                [CHROME, "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
                 f"--user-data-dir={profile}", "--virtual-time-budget=30000", "--dump-dom",
                 f"--window-size={size}",
                 f"{self.base}/tests/activity_harness.html?fixture={fixture}&action={action}&mode={mode}{extra}"],
                capture_output=True, text=True, timeout=90).stdout
        finally:
            shutil.rmtree(profile, ignore_errors=True)
        m = re.search(r'<pre id="test-result">(.*?)</pre>', dom, re.S)
        self.assertIsNotNone(m, "harness produced no result")
        return json.loads(html.unescape(m.group(1)))

    def run_activity_realtime(self, fixture, action="", mode="", wait=30):
        """run_activity in real time, for what virtual time can't fast-forward (MediaRecorder):
        Chrome driven over --remote-debugging-pipe (fds 3 and 4, NUL-separated JSON)."""
        profile = tempfile.mkdtemp(prefix="bling-activity-test-")
        to_chrome, from_chrome = os.pipe(), os.pipe()

        def pipes():
            os.dup2(to_chrome[0], 3)
            os.dup2(from_chrome[1], 4)
        chrome = subprocess.Popen(
            [CHROME, "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
             f"--user-data-dir={profile}", "--remote-debugging-pipe", "about:blank"],
            preexec_fn=pipes, close_fds=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        os.close(to_chrome[0])
        os.close(from_chrome[1])
        state = {"id": 0, "buf": b""}

        def send(method, params, session=None):
            state["id"] += 1
            msg = {"id": state["id"], "method": method, "params": params, **({"sessionId": session} if session else {})}
            os.write(to_chrome[1], json.dumps(msg).encode() + b"\0")
            while True:
                while b"\0" not in state["buf"]:
                    chunk = os.read(from_chrome[0], 65536)
                    if not chunk:
                        raise RuntimeError("Chrome closed its pipe")
                    state["buf"] += chunk
                line, state["buf"] = state["buf"].split(b"\0", 1)
                reply = json.loads(line)
                if reply.get("id") == state["id"]:
                    return reply.get("result", {})
        try:
            url = f"{self.base}/tests/activity_harness.html?fixture={fixture}&action={action}&mode={mode}"
            target = send("Target.createTarget", {"url": url})["targetId"]
            session = send("Target.attachToTarget", {"targetId": target, "flatten": True})["sessionId"]
            deadline = time.monotonic() + wait
            while time.monotonic() < deadline:
                time.sleep(0.5)
                result = send("Runtime.evaluate", {"expression":
                              "(document.getElementById('test-result') || {}).textContent || ''"}, session)
                text = result.get("result", {}).get("value")
                if text:
                    return json.loads(text)
            self.fail("harness produced no result")
        finally:
            chrome.kill()
            chrome.wait()
            os.close(to_chrome[1])
            os.close(from_chrome[0])
            shutil.rmtree(profile, ignore_errors=True)

    def test_lists_clips(self):
        r = self.run_activity("clips")
        self.assertEqual(r["errors"], [])
        self.assertEqual(r["toasts"], [])
        self.assertEqual(r["items"], 3)
        self.assertIn("5 minutes ago", r["tableText"])
        self.assertIn("POST /api/v4/accounts/1/media?start_time=1970-01-01T00%3A00%3A00%2B0000", r["requests"])
        for clip in (101, 102, 103):
            self.assertIn(f"GET /api/v2/accounts/1/media/thumb/{clip}_s.jpg", r["requests"])
        # The newest clip is selected and its video fetched.
        self.assertIn("GET /api/v2/accounts/1/media/clip/101.mp4", r["requests"])

    def test_v4_clips(self):
        # Blink's current list: 64-bit ids, URLs with the host, no network_id, entries without a video.
        r = self.run_activity("v4", action="deleteone")
        self.assertEqual(r["errors"], [])
        self.assertEqual(r["toasts"], [])
        self.assertIn("GET /api/v4/accounts/1/media/EVM-1/thumbnail/contents", r["requests"])
        self.assertIn("GET /api/v4/accounts/1/media/EVM-1/video/contents", r["requests"])
        self.assertEqual(r["firstNetwork"], "1")  # from the homescreen camera named Laundry
        # The id goes back exactly, as a number.
        self.assertEqual(r["posts"][0]["raw"], '{"media_list":[1234567890123456789]}')
        self.assertEqual(r["items"], 0)  # the entry without a video isn't listed

    def test_select_by_kind(self):
        r = self.run_activity("labelled", action="kinds")
        self.assertEqual(r["errors"], [])
        self.assertEqual(r["kindBoxes"], ["Human", "Deer", "Squirrel off", "Other off"])
        # Ticking a kind shows only clips of the kinds ticked, and picks them all; All stays clear.
        self.assertEqual(r["deer"], {"shown": ["Front door"], "picked": ["Front door"], "ticked": ["Deer"],
                                     "all": False, "some": False})
        self.assertEqual(r["both"], {"shown": ["Laundry", "Front door"], "picked": ["Laundry", "Front door"],
                                     "ticked": ["Human", "Deer"], "all": False, "some": False})
        self.assertEqual(r["human"], {"shown": ["Laundry"], "picked": ["Laundry"], "ticked": ["Human"],
                                      "all": False, "some": False})
        self.assertEqual(len(r["posts"]), 1)  # only the Human clip is deleted
        self.assertIn("/clip/delete/5002", r["posts"][0]["url"])
        self.assertEqual(r["kinds"], ["Deer"])
        # Then All: the kinds untick and every clip left is shown and picked.
        self.assertEqual(r["all"], {"shown": ["Front door"], "picked": ["Front door"], "ticked": [],
                                    "all": True, "some": False})

    def test_clips_without_labels(self):
        r = self.run_activity("local", action="kinds")
        self.assertEqual(r["errors"], [])
        self.assertEqual(r["kindBoxes"], ["Human off", "Deer off", "Squirrel off", "Other off"])
        self.assertEqual((r["items"], r["kinds"], r["posts"]), (2, [], []))

    def test_more_pages_use_the_pagination_key(self):
        r = self.run_activity("clips")
        self.assertIn("POST /api/v4/accounts/1/media?start_time=1970-01-01T00%3A00%3A00%2B0000&pagination_key=7713263795521425123",
                      r["requests"])

    def test_empty_page_does_not_end_the_list(self):
        r = self.run_activity("gap")
        self.assertEqual(r["errors"], [])
        self.assertIn("POST /api/v4/accounts/1/media?start_time=1970-01-01T00%3A00%3A00%2B0000&pagination_key=222",
                      r["requests"])
        self.assertEqual(r["items"], 2)

    def test_empty_pages_stop_after_ten(self):
        r = self.run_activity("endless")
        self.assertEqual(r["errors"], [])
        pages = [q for q in r["requests"] if q.startswith("POST /api/v4/accounts/1/media?")]
        self.assertEqual(len(pages), 11)  # page 1, then ten empty ones

    NO_CLIPS = "No clips found in Blink's cloud storage or on a Sync Module."

    def test_no_clips_says_so(self):
        # "empty" is Blink's real response for an account without cloud clips.
        for fixture in ("empty", "deleted", "localempty"):
            with self.subTest(fixture=fixture):
                r = self.run_activity(fixture)
                self.assertEqual(r["errors"], [])
                self.assertEqual(r["items"], 0)
                self.assertEqual(r["videoText"], self.NO_CLIPS)
                self.assertGreaterEqual(r["emptyContrast"], 3, f"message hard to see: {r['emptyColor']} on {r['emptyBackground']}")

    def test_unexpected_response_says_so(self):
        r = self.run_activity("nomedia")
        self.assertEqual(r["items"], 0)
        self.assertEqual(r["videoText"], self.NO_CLIPS)
        self.assertEqual(r["toasts"], ["Unexpected response for cloud clips (see the browser console)"])

    def local_requests(self, r):
        prefix = "/api/v1/accounts/1/networks/1/sync_modules/5/local_storage"
        return [q.replace(prefix, "LS") for q in r["requests"] if prefix in q]

    def test_lists_and_plays_local_storage_clips(self):
        r = self.run_activity("local")
        self.assertEqual(r["errors"], [])
        self.assertEqual(r["toasts"], [])
        self.assertEqual(r["items"], 2)
        self.assertEqual(r["localTiles"], 2)
        # Newest first; manifest camera names ("Frontdoor") mapped back to real names.
        self.assertTrue(r["clips"][0].startswith("Laundry – "), r["clips"])
        self.assertTrue(r["clips"][1].startswith("Front door – "), r["clips"])
        self.assertTrue(all(c.endswith("(Sync Module local storage)") for c in r["clips"]))
        # Manifest requested, command polled until complete, manifest fetched; then the newest
        # clip (5002) is uploaded on request and downloaded, and plays from a blob URL.
        self.assertEqual(self.local_requests(r), [
            "POST LS/manifest/request", "GET LS/manifest/request/900",
            "POST LS/manifest/77/clip/request/5002", "GET LS/manifest/77/clip/request/5002"])
        self.assertGreaterEqual(r["requests"].count("GET /network/1/command/900"), 2)
        self.assertGreaterEqual(r["requests"].count("GET /network/1/command/901"), 2)
        self.assertEqual(r["videoSrc"], "blob:...")
        # The inactive Sync Module (network 2) is left alone.
        self.assertFalse(any("sync_modules/6" in q for q in r["requests"]))

    def test_download_local_clips(self):
        r = self.run_activity("local", action="download")
        self.assertEqual(r["errors"], [])
        self.assertEqual(r["toasts"], [])
        names = sorted(d["name"] for d in r["downloads"])
        self.assertEqual(len(names), 2, r["downloads"])
        self.assertRegex(names[0], r"^Front door \d{4}-\d\d-\d\d \d\d\.\d\d\.\d\d\.mp4$")
        self.assertRegex(names[1], r"^Laundry \d{4}-\d\d-\d\d \d\d\.\d\d\.\d\d\.mp4$")
        self.assertTrue(all(d["href"] == "blob" for d in r["downloads"]))
        # Laundry (5002) was already fetched to play it, so only Front door (5001) is requested now.
        after = [q for q in r["requests"][r["requestsBeforeDownload"]:] if "clip/request" in q]
        self.assertEqual([q.rsplit("/", 1)[1] for q in after], ["5001", "5001"])  # POST then GET
        self.assertEqual(r["thumbnailIcons"], 0, "download belongs on the player, not the thumbnails")

    def test_download_cloud_clips(self):
        # Named like local ones: the player's own Download could only save "download.mp4".
        r = self.run_activity("clips", action="download")
        self.assertEqual(r["errors"], [])
        self.assertEqual(r["toasts"], [])
        names = sorted(d["name"] for d in r["downloads"])
        self.assertEqual(len(names), 3, r["downloads"])
        self.assertRegex(names[0], r"^Front door \d{4}-\d\d-\d\d \d\d\.\d\d\.\d\d\.mp4$")
        self.assertRegex(names[2], r"^Laundry \d{4}-\d\d-\d\d \d\d\.\d\d\.\d\d\.mp4$")
        self.assertTrue(all(d["href"] == "data" for d in r["downloads"]))

    @unittest.skipUnless(shutil.which("ffmpeg"), "needs ffmpeg")
    def test_download_link_sits_on_the_picture(self):
        # A 16:9 clip in a taller player has bars above and below it; the link goes just
        # inside the picture's top right corner, not on the bar.
        clip = os.path.join(ROOT, "tests", "picture.mp4")
        subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=white:s=320x180:d=1",
                        "-pix_fmt", "yuv420p", clip], check=True)
        try:
            r = self.run_activity("clips", action="picture")
        finally:
            os.remove(clip)
        self.assertEqual(r["errors"], [])
        p, v = r["picture"], r["picture"]["video"]
        scale = min(v["width"] / p["videoWidth"], v["height"] / p["videoHeight"])
        top = v["top"] + (v["height"] - p["videoHeight"] * scale) / 2
        right = v["left"] + (v["width"] + p["videoWidth"] * scale) / 2
        self.assertGreater(top - v["top"], 20, "the test needs bars above the picture")
        self.assertTrue(top < p["link"]["top"] < top + 40, (top, p["link"]))
        self.assertTrue(right - 40 < p["link"]["right"] < right, (right, p["link"]))

    def test_photo_capture_clock(self):
        # A Photo Capture video is 24 hourly pictures, the last at the clip's time: a clock
        # over the player shows the time of the one on screen.
        r = self.run_activity("photocapture", action="clock")
        self.assertEqual(r["errors"], [])
        self.assertIn("Photo Capture", r["clips"][0])
        self.assertEqual(r["kinds"], ["Photo Capture"])  # on the thumbnail, under the name
        self.assertEqual(r["clocks"], 1)
        last, hour = 1798222010000, 3600000  # 2026-12-25T18:06:50Z
        self.assertEqual(r["clockTimes"], [last - 23 * hour, last - 23 * hour, last - 22 * hour, last, last])

    def test_login_form_prefills_last_login(self):
        r = self.run_activity("empty", mode="login")
        self.assertEqual(r["errors"], [])
        self.assertTrue(r["loginOpen"])
        self.assertIn("GET auth/last-login", r["requests"])
        self.assertEqual(r["userValue"], "test@example.com")
        self.assertTrue(r["userLabelFloats"], "label overlaps the prefilled name")
        self.assertEqual(r["focused"], "passwordInput")
        self.assertFalse(r["rememberHidden"])
        self.assertEqual(r["rememberLabel"], "Don't ask again on this computer")

    def test_login_form_prefers_this_browsers_last_login(self):
        r = self.run_activity("empty", mode="login", extra="&lastuser=me@example.com")
        self.assertEqual(r["errors"], [])
        self.assertEqual(r["userValue"], "me@example.com")
        self.assertTrue(r["userLabelFloats"])

    def test_public_proxy_remembers_in_the_browser(self):
        r = self.run_activity("empty", mode="login", extra="&proxy=public")
        self.assertEqual(r["errors"], [])
        self.assertEqual(r["userValue"], "")
        self.assertEqual(r["focused"], "userInput")  # not the breadcrumbs above it
        self.assertFalse(r["rememberHidden"])
        self.assertEqual(r["rememberLabel"], "Don't ask again in this browser")
        r = self.run_activity("empty", mode="login", extra="&proxy=public&lastuser=me@example.com")
        self.assertEqual(r["userValue"], "me@example.com")
        self.assertFalse(r["rememberHidden"])

    def test_shared_account_signs_in_without_a_form(self):
        # The session this browser had before is not used: the proxy's account is.
        r = self.run_activity("clips", extra="&proxy=shared")
        self.assertEqual(r["errors"], [])
        self.assertFalse(r["loginOpen"])
        self.assertFalse(r["signoutShown"], "Sign out offered for everyone's account")
        self.assertEqual(r["items"], 3)
        self.assertIn("POST auth/account", r["requests"])
        self.assertNotIn("POST auth/refresh", r["requests"])
        self.assertEqual(r["toasts"], [])

    def test_shared_account_not_signed_in_yet_shows_the_form(self):
        r = self.run_activity("clips", mode="login", extra="&proxy=unshared")
        self.assertEqual(r["errors"], [])
        self.assertTrue(r["loginOpen"])
        self.assertEqual(r["toasts"], [])

    def test_sign_out_drops_the_session_but_keeps_the_device(self):
        r = self.run_activity("clips", action="signout")
        self.assertEqual(r["errors"], [])
        self.assertTrue(r.get("signedOut"), "page not reloaded after Sign out")
        self.assertEqual(r["tokenAfterSignOut"], {"hardware_id": "00000000-0000-0000-0000-000000000000"})
        self.assertTrue(r["loginOpen"])
        self.assertFalse(r["signoutShown"])
        self.assertEqual(r["userValue"], "test@example.com")

    def test_refresh_is_retried_when_blink_is_down(self):
        r = self.run_activity("clips", extra="&refresh=flaky")
        self.assertEqual(r["errors"], [])
        self.assertEqual(r["toasts"], [])
        self.assertEqual(r["requests"].count("POST auth/refresh"), 3)
        self.assertEqual(r["items"], 3)  # signed in after all

    def test_rejected_refresh_drops_the_session(self):
        r = self.run_activity("clips", extra="&refresh=rejected")
        self.assertEqual(r["errors"], [])
        self.assertEqual(r["requests"].count("POST auth/refresh"), 1)
        self.assertEqual(r["token"], {"hardware_id": "00000000-0000-0000-0000-000000000000"})
        self.assertTrue(r["loginOpen"])

    def test_thumbnail_url_with_only_a_timestamp(self):
        r = self.run_activity("empty", action="cameras", extra="&thumb=/api/v3/media/x/thumbnail%3Fts=5")
        self.assertEqual(r["errors"], [])
        self.assertIn("GET /api/v3/media/x/thumbnail?ts=5", r["requests"])

    def test_two_cards_fill_the_width(self):
        r = self.run_activity("empty", action="cameras")
        self.assertEqual(r["errors"], [])
        a, b = r["cards"][:2]
        self.assertEqual(a["top"], b["top"], "second card wrapped")
        self.assertGreater(a["width"], 320)
        self.assertLessEqual(b["left"] + b["width"] + 10, r["gridWidth"])
        self.assertGreater(b["left"] + b["width"] + 10, r["gridWidth"] - 4, "cards don't fill the width")
        self.assertLessEqual(abs(r["sliderValue"] - a["width"]), 25)  # nearest 50px step
        # Once the slider is moved, its size sticks.
        self.assertEqual((r["widthAfterSlider"], r["widthAfterResize"]), (420, 420))
        # Its far end is one card the width of the content, never wider: also when the
        # content narrows afterwards.
        self.assertEqual(r["widthAtSliderEnd"], r["gridWidthAtSliderEnd"] - 10)
        self.assertEqual(r["widthNarrowed"], r["gridWidthNarrowed"] - 10)
        self.assertLess(r["widthNarrowed"], 420)

    def test_refresh_fetches_only_new_thumbnails(self):
        r = self.run_activity("armed", action="refresh")
        self.assertEqual(r["errors"], [])
        self.assertEqual(r["toasts"], [])
        # Laundry has motion detection off: Blink records nothing for it, so it isn't asked.
        self.assertEqual(r["statusRequests"], ["GET /network/1/camera/10"])
        self.assertEqual(r["thumbRequests"],
                         ["GET /api/v3/media/accounts/1/networks/1/catalina/10/thumbnail/thumbnail.jpg?ts=1700000600&ext="])
        self.assertEqual(r["snapshots"], [])  # no camera is woken
        # A red dot on the card while it's being checked, gone after.
        self.assertEqual(r["dotsDuring"], ["rgb(229, 57, 53)"])
        self.assertEqual(r["dotsAt700ms"], ["rgb(229, 57, 53)"])  # lit at least a second
        self.assertEqual(r["dotsAfter"], [])
        # When the next check is, above the card size control: a time, not a countdown.
        self.assertRegex(r["countdownBefore"], r"^Next poll at \d{1,2}:\d\d [AP]M$")
        self.assertRegex(r["countdownAfter"], r"^Next poll at \d{1,2}:\d\d [AP]M$")

    def test_refresh_on_picking_a_location_tab(self):
        r = self.run_activity("armed", action="refresh", mode="tab")
        self.assertEqual(r["errors"], [])
        self.assertEqual(r["statusRequests"], ["GET /network/1/camera/10"])

    def test_refresh_on_clicking_the_countdown(self):
        r = self.run_activity("armed", action="refresh", mode="click")
        self.assertEqual(r["errors"], [])
        self.assertEqual(r["statusRequests"], ["GET /network/1/camera/10"])
        self.assertRegex(r["countdownAfter"], r"^Next poll at \d{1,2}:\d\d [AP]M$")

    def test_refresh_skips_a_hidden_card(self):
        r = self.run_activity("armed", action="refresh", mode="hidden")
        self.assertEqual(r["errors"], [])
        self.assertEqual((r["statusRequests"], r["thumbRequests"]), ([], []))

    def test_refresh_skips_a_disarmed_location(self):
        r = self.run_activity("empty", action="refresh")
        self.assertEqual(r["errors"], [])
        self.assertEqual((r["statusRequests"], r["thumbRequests"]), ([], []))

    def test_snapshot_waits_for_the_new_image(self):
        r = self.run_activity("empty", action="snapshot")
        self.assertEqual(r["errors"], [])
        self.assertEqual(r["toasts"], [])
        self.assertEqual(r["image"], "new")
        self.assertEqual(r["snapshotFetches"], 3)

    def test_one_card_across_a_narrow_window(self):
        r = self.run_activity("empty", action="cameras", size="500,800")
        self.assertEqual(r["errors"], [])
        a, b = r["cards"][:2]
        self.assertLess(a["top"], b["top"])
        self.assertGreater(a["width"] + 10, r["gridWidth"] - 4)
        # The cards are taller than the window: scrolled to the end, none is under the tray.
        t = r["tray"]
        self.assertTrue(t["overflows"])
        self.assertEqual(t["bottom"], t["windowHeight"])
        self.assertLessEqual(t["lastCardBottom"], t["top"])

    def test_breadcrumbs_under_a_path(self):
        """The harness is at /tests/, so the page thinks it is part of a site there."""
        r = self.run_activity("empty", action="cameras")
        self.assertEqual(r["crumbs"], ["mintyfresh › Blink /"])
        self.assertTrue(r["crumbClickable"], "something lies over the breadcrumbs")
        self.assertFalse(r["pageOverflows"], "the breadcrumbs pushed the page past the window")

    def test_names_are_text_not_markup(self):
        r = self.run_activity("markup", action="cameras")
        self.assertEqual(r["errors"], [])
        self.assertIn("<img src=x> R&D 'door'", r["titles"])
        self.assertIn("<b>Home</b>", [t.strip() for t in r["tabNames"]])
        self.assertEqual(r["markup"], 0)

    def test_tray_at_the_bottom(self):
        r = self.run_activity("empty", action="cameras")
        self.assertEqual(r["errors"], [])
        t = r["tray"]
        self.assertFalse(t["overflows"])
        self.assertEqual(t["bottom"], t["windowHeight"])  # at the bottom even with few cards
        self.assertTrue(t["countdownLeftOfSize"])
        self.assertRegex(t["countdownText"], r"^Next poll at \d{1,2}:\d\d [AP]M$")

    def test_record_live_view(self):
        # Chrome records the video element; "canvas" is the fallback for browsers without
        # HTMLMediaElement.captureStream (Safari, Firefox).
        for mode in ("", "canvas"):
            with self.subTest(mode=mode or "captureStream"):
                r = self.run_activity_realtime("empty", action="record", mode=mode)
                self.assertEqual(r["errors"], [])
                self.assertEqual(r["toasts"], [])
                self.assertFalse(r["shownBeforeLive"])
                self.assertEqual(r["recording"], {"title": "Stop recording", "stop": True})
                self.assertEqual(r["stopped"], {"title": "Record live view", "circle": True})
                self.assertEqual(len(r["downloads"]), 1)
                d = r["downloads"][0]
                self.assertEqual(d["href"], "blob")
                self.assertRegex(d["name"], r"^Front door \d{4}-\d\d-\d\d \d\d\.\d\d\.\d\d\.(mp4|webm)$")

    def test_arm_and_motion_toggles(self):
        r = self.run_activity("empty", action="toggles")
        self.assertEqual(r["errors"], [])
        self.assertEqual(r["toasts"], [])
        self.assertEqual(r["before"], {"armed": False, "armTitle": "Disarmed: click to arm",
                                       "frontDoor": True, "frontDoorTitle": "Motion detection on: click to turn off",
                                       "laundry": False, "activeTab": "All"})
        self.assertEqual(r["busy"], {"arm": True, "motion": True})
        self.assertEqual(r["changes"], ["POST /api/v1/accounts/1/networks/1/state/arm",
                                        "POST /network/1/camera/10/disable"])
        # Changed once the Sync Module finished; the lock is not a click on its tab.
        self.assertEqual(r["after"], {"armed": True, "armTitle": "Armed: click to disarm",
                                      "frontDoor": False, "frontDoorTitle": "Motion detection off: click to turn on",
                                      "laundry": False, "activeTab": "All"})

    def test_failed_arm_keeps_the_state(self):
        r = self.run_activity("armfail", action="toggles")
        self.assertEqual(r["errors"], [])
        self.assertEqual(r["toasts"], ["Sync Module command failed (999)"])
        self.assertFalse(r["after"]["armed"])
        self.assertFalse(r["after"]["frontDoor"])  # motion still changed

    def test_location_tab_kept_between_pages(self):
        r = self.run_activity("locations", action="keeptab")
        self.assertEqual(r["errors"], [])
        self.assertEqual(r["camerasPicked"], "Cabin")
        self.assertEqual(r["activityTab"], "Cabin")
        self.assertEqual(r["activityShown"], ["Dock"])
        self.assertEqual(r["camerasBack"], "Barn")

    def test_location_tabs_filter_the_clips(self):
        r = self.run_activity("locations", action="locations")
        self.assertEqual(r["errors"], [])
        self.assertEqual(r["tabs"], ["All", "Barn", "Cabin", "Home"])
        home, cabin, barn = (r["locations"][n] for n in ("Home", "Cabin", "Barn"))
        # Home: its cloud clips and its Sync Module's (network 1) local clips, newest first.
        self.assertEqual(home["clips"], ["Front door", "Laundry", "Front door", "Laundry"])
        self.assertTrue(home["selected"])
        self.assertEqual(cabin["clips"], ["Dock"])
        self.assertTrue(cabin["selected"].startswith("Dock"))
        self.assertEqual(barn["clips"], [])
        self.assertIsNone(barn["selected"])
        self.assertEqual(barn["message"], "No clips for Barn.")
        self.assertEqual(r["items"], 5)  # all still listed, only hidden

    def test_select_and_delete_clips(self):
        r = self.run_activity("mixed", action="delete")
        self.assertEqual(r["errors"], [])
        self.assertEqual(r["toolsAtStart"], {"all": False, "some": False, "button": "Delete", "disabled": True})
        self.assertEqual(r["toolsAllPicked"], {"all": True, "some": False, "button": "Delete (4)", "disabled": False})
        self.assertTrue(r["selectedUnchangedByPick"], "ticking a box played the clip")
        self.assertEqual(r["toolsTwoPicked"], {"all": False, "some": True, "button": "Delete (2)", "disabled": False})
        self.assertEqual(len(r["confirms"]), 1)
        self.assertIn("Delete 2 clips?", r["confirms"][0])
        self.assertIn("Sync Module", r["confirms"][0])
        self.assertEqual(r["posts"], [
            {"url": "/api/v1/accounts/1/media/delete", "data": {"media_list": [101]}, "raw": '{"media_list":[101]}'},
            {"url": "/api/v1/accounts/1/networks/1/sync_modules/5/local_storage/manifest/77/clip/delete/5002", "data": None, "raw": None}])
        # Gone from the list; the next clip is now selected (playing).
        self.assertEqual(r["remaining"], ["Front door*", "Laundry"])
        self.assertEqual(r["toolsAfter"], {"all": False, "some": False, "button": "Delete", "disabled": True})
        self.assertEqual(r["toasts"], [])

    def test_failed_delete_keeps_the_clips(self):
        r = self.run_activity("mixedfail", action="delete")
        self.assertEqual(len(r["errors"]), 1)
        self.assertIn("Some clips weren't deleted", r["errors"][0])  # showError logs it too
        # The cloud delete failed: that clip stays (still ticked); the local one went.
        self.assertEqual([t.rstrip("*") for t in r["remaining"]], ["Front door", "Front door", "Laundry"])
        self.assertEqual(r["toolsAfter"]["button"], "Delete (1)")
        self.assertEqual(len(r["toasts"]), 1)
        self.assertIn("Some clips weren't deleted", r["toasts"][0])

    def test_busy_sync_module_is_retried(self):
        r = self.run_activity("localbusy")
        self.assertEqual(r["errors"], [])
        self.assertEqual(r["items"], 2)
        self.assertEqual(self.local_requests(r)[:3], [
            "POST LS/manifest/request", "GET LS/manifest/request/900", "GET LS/manifest/request/900"])

    def test_failed_sync_module_command_shows_toast(self):
        r = self.run_activity("localfail")
        self.assertEqual(r["items"], 0)
        self.assertEqual(r["toasts"], ["Sync Module command failed (999)"])
        self.assertEqual(r["videoText"], self.NO_CLIPS)

    def test_cloud_and_local_clips_are_merged_newest_first(self):
        r = self.run_activity("mixed")
        self.assertEqual(r["errors"], [])
        self.assertEqual(r["items"], 4)
        names = [c.split(" – ")[0] + (" (local)" if c.endswith("storage)") else "") for c in r["clips"]]
        # cloud 5 min, local 10 min, local 30 min, cloud 120 min
        self.assertEqual(names, ["Front door", "Laundry (local)", "Front door (local)", "Laundry"])
        self.assertEqual(r["videoSrc"], "data:...")  # newest (a cloud clip) selected

    def test_server_error_shows_toast(self):
        r = self.run_activity("error500")
        self.assertEqual(r["items"], 0)
        self.assertEqual(len(r["toasts"]), 1, r)
        self.assertTrue(r["toasts"][0].startswith("Activity request failed (500"), r["toasts"])


if __name__ == "__main__":
    unittest.main()
