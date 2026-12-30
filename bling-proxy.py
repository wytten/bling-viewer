#!/usr/bin/env python3
"""Serve bling-viewer and relay Blink API calls so the browser needs no CORS bypass.

Requests for /https://<host>/<path> are forwarded to https://<host>/<path> and the
response is returned, without CORS headers: only the viewer's own pages may use this.
Everything else is served as a static file from this directory. Standard library only.

Blink's OAuth v2 login (PKCE, cookies, CSRF token scraped from HTML) can't run in
the browser, so it is done here behind three local JSON endpoints:

  POST /auth/login    {email, password, hardware_id?} -> tokens | {2fa_required, session}
  POST /auth/verify   {session, pin, remember?}       -> tokens

With remember, Blink's long-lived login cookies and the device's hardware_id are saved
under ~/.config/bling-viewer/ (BLING_REMEMBER_DIR overrides) so later logins with the
same email can skip the 2FA pin. With BLING_PUBLIC=1 they go back to the browser instead,
in an HttpOnly cookie sent only to /auth/, so only that browser skips the pin.
  POST /auth/refresh  {refresh_token, hardware_id}    -> tokens
  GET  /auth/last-login                               -> {email} of the last sign-in, or {}
                                                         ({public: true} with BLING_PUBLIC=1,
                                                          {shared: true} with BLING_ACCOUNT)
  POST /auth/account  {}                              -> tokens of the shared account

Shared account (BLING_ACCOUNT=<file>): the proxy keeps one Blink sign-in in that file and
every visitor uses it, so they need no Blink login of their own. The first sign-in (or the
next, once Blink rejects the saved one) becomes the shared account; the page then gets its
tokens from /auth/account, without the refresh token, which never leaves the proxy. Only for
a proxy behind a login of its own: /auth/account answers only requests that carry
X-Remote-User, which that login (e.g. Apache's) must set, replacing any the browser sent.

GET /version returns the short git commit id the viewer is running from (from a VERSION
file if there is one, e.g. in a copy deployed without .git), shown in the drawer.

GET /labels returns what each Sync Module clip shows, from the JSON file named by BLING_LABELS
(written by something else; {} without one): {"<network>/<camera>/<created_at>": {label, score,
what}}, camera and created_at as in the module's clip list, label Human, Deer, Squirrel or Other.

"tokens" is {access_token, refresh_token, expires_in, hardware_id, tier, account_id}.

Live view: Blink streams over its own "immis" protocol, which browsers can't play.
POST /live/start {camera_id, network_id, serial, server, command_id, polling_interval,
token, region} connects to that stream, pipes it through ffmpeg (required for live
view) and returns {stream, url}: a random id, and an HLS playlist served from
/live/<stream>/. It wants a token Blink accepts, and only connects to public addresses,
on port 443. Only the page that started it knows the id, which is what it takes to
watch or stop it. POST /live/stop {stream} ends it; streams also stop when the player
goes idle.

Behind a reverse proxy the viewer can live under a path (e.g. /blink/): its URLs are
relative to the page, and the proxy prefixes relayed redirects with X-Forwarded-Prefix.

BLING_PUBLIC=1 is for a proxy anyone can reach: it saves no email, and a remembered
device lives only in the cookie of the browser that ticked the box, so every other
browser's sign-in needs Blink's 2FA pin.

Usage: bling-proxy.py [port]   (default 3000, listens on 127.0.0.1)
       BLING_PROXY_DEBUG=1 bling-proxy.py   also logs small JSON response bodies, and
                                            each login step (no passwords or tokens)
"""
import base64
import hashlib
import http.cookiejar
import ipaddress
import json
import os
import re
import secrets
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid
from functools import partial
from html.parser import HTMLParser
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlencode, urlsplit

# BLING_PROXY_DEBUG=1 also logs small JSON response bodies (they can contain account details).
DEBUG = bool(os.environ.get("BLING_PROXY_DEBUG"))

# Only relay to Blink's servers so this can't be used as an open proxy.
ALLOWED_HOST = re.compile(r"(^|\.)immedia-semi\.com$")
RELAY_SCHEMES = {"https"}  # never http, which would send Blink's token in the clear

DROP_REQUEST = {"host", "origin", "referer", "connection", "accept-encoding",
                "content-length", "keep-alive", "upgrade", "te",
                "authorization", "x-blink-authorization",  # see Handler.relay
                "cookie"}  # the page's own (DEVICE_COOKIE), never Blink's
DROP_RESPONSE = {"connection", "transfer-encoding", "keep-alive", "content-length",
                 "content-encoding", "upgrade"}

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


opener = urllib.request.build_opener(NoRedirect)


# --- Blink OAuth v2 (mirrors fronzbot/blinkpy) -------------------------------

OAUTH_BASE = "https://api.oauth.blink.com"
OAUTH_AUTHORIZE = OAUTH_BASE + "/oauth/v2/authorize"
OAUTH_SIGNIN = OAUTH_BASE + "/oauth/v2/signin"
OAUTH_2FA_VERIFY = OAUTH_BASE + "/oauth/v2/2fa/verify"
OAUTH_TOKEN = OAUTH_BASE + "/oauth/token"
TIER_INFO = "https://rest-prod.immedia-semi.com/api/v1/users/tier_info"
OAUTH_CLIENT_ID = "ios"
OAUTH_SCOPE = "client"
OAUTH_REDIRECT_URI = "immedia-blink://applinks.blink.com/signin/callback"
BROWSER_UA = ("Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) "
              "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1")
TOKEN_UA = "Blink/2511191620 CFNetwork/3860.200.71 Darwin/25.1.0"
API_UA = "27.0ANDROID_28373244"
HTML_ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"

PENDING_TTL = 600  # seconds a login may wait for its 2FA pin
MAX_PENDING = 100  # logins waiting at once; one more drops the oldest
MAX_JSON = 64 * 1024  # bytes in a request to the proxy itself
MAX_RELAY = 1024 * 1024  # bytes in a request passed on to Blink

# "Remember this computer": Blink's long-lived OAuth cookies plus the device's hardware_id,
# kept by the proxy (the browser may be incognito) so later logins can skip the 2FA pin.
REMEMBER_DIR = os.environ.get("BLING_REMEMBER_DIR") or os.path.join(
    os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config"), "bling-viewer")
# Public (BLING_PUBLIC=1, for a proxy anyone can reach): keep no email and save no device,
# so neither the last sign-in nor a 2FA bypass is there for every visitor. The page keeps
# the last email itself, in localStorage, and a remembered device is kept by the browser
# that asked for it, in DEVICE_COOKIE.
PUBLIC = os.environ.get("BLING_PUBLIC") == "1"
DEVICE_COOKIE = "bling-device"
DEVICE_COOKIE_MAX = 3800  # bytes; browsers drop cookies over about 4 KB
# Sign-in attempts (passwords and pins) allowed in SIGN_IN_WINDOW seconds, from one client
# and from everyone: Blink sees them all coming from this machine, and could block it.
SIGN_IN_WINDOW = 15 * 60
MAX_SIGN_INS = 20
MAX_SIGN_INS_ALL = 100
sign_ins = []      # (time, client) of the recent ones, oldest first
sign_ins_lock = threading.Lock()
pending = {}       # session id -> OAuthLogin awaiting 2FA
pending_lock = threading.Lock()
ACCOUNT_FILE = os.environ.get("BLING_ACCOUNT")  # the shared account, if there is one
LABELS_FILE = os.environ.get("BLING_LABELS")  # what each clip shows, if something labels them
account_lock = threading.Lock()  # one refresh at a time: Blink may rotate the refresh token
ACCOUNT_RENEW = 300  # seconds before expiry that the shared access token is renewed


class ApiError(Exception):
    def __init__(self, message, status=401):
        super().__init__(message)
        self.status = status


class CsrfParser(HTMLParser):
    """Pull csrf-token out of <script id="oauth-args" type="application/json">."""

    def __init__(self):
        super().__init__()
        self.token = None
        self._in = False

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        self._in = tag == "script" and a.get("id") == "oauth-args"

    def handle_data(self, data):
        if self._in:
            try:
                self.token = json.loads(data).get("csrf-token")
            except (ValueError, AttributeError):
                pass
            self._in = False

    def handle_endtag(self, tag):
        self._in = False


def fetch(op, url, data=None, headers=None, method=None):
    """Make a request; return (status, headers, body) without raising on non-2xx."""
    fields = list(data) if isinstance(data, dict) else None
    if isinstance(data, dict):
        data = urlencode(data).encode()
    req = urllib.request.Request(url, data=data, headers=headers or {}, method=method)
    try:
        with op.open(req, timeout=30) as r:
            result = r.status, r.headers, r.read()
    except urllib.error.HTTPError as e:
        with e:
            result = e.code, e.headers, e.read()
    except Exception as e:
        raise ApiError(f"Cannot reach Blink: {e}", 502)
    if DEBUG:
        debug_fetch(req, fields, *result)
    return result


SECRET_FIELD = re.compile(r'("?(?:access_token|refresh_token|id_token|token|password|code|'
                          r'csrf-token|csrf_token)"?\s*[:=]\s*"?)[^",&\s<]+', re.I)


def debug_fetch(req, fields, status, headers, body):
    """BLING_PROXY_DEBUG: one login step, without secrets (form values, tokens, codes)."""
    u = urlsplit(req.full_url)
    line = f"debug {req.get_method()} {u.scheme}://{u.netloc}{u.path} -> {status}"
    if fields:
        line += f" (sent {', '.join(fields)})"
    if headers.get("Location"):
        loc = urlsplit(headers["Location"])
        line += f" Location: {loc.scheme}://{loc.netloc}{loc.path}{'?…' if loc.query else ''}"
    cookies = [c.split("=", 1)[0] for c in headers.get_all("Set-Cookie") or []]
    if cookies:
        line += f" cookies: {', '.join(cookies)}"
    ctype = headers.get("Content-Type") or ""
    line += f" [{ctype or 'no type'}, {len(body)} bytes]"
    if req.full_url != OAUTH_TOKEN and body and ("json" in ctype or status >= 400):
        line += " " + SECRET_FIELD.sub(r"\1…", body[:600].decode("utf-8", "replace")).replace("\n", " ")
    print(line, file=sys.stderr, flush=True)


def as_json(body):
    try:
        return json.loads(body)
    except ValueError:
        return {}


def exchange(data):
    """POST to the token endpoint and add the account's tier and id."""
    status, _, body = fetch(opener, OAUTH_TOKEN, data, {
        "User-Agent": TOKEN_UA, "Accept": "*/*",
        "Content-Type": "application/x-www-form-urlencoded"})
    tokens = as_json(body)
    if status != 200 or "access_token" not in tokens:
        # Only a 4xx rejects the token; anything else is Blink's trouble, and the page retries.
        rejected = 400 <= status < 500 and status != 429
        raise ApiError(tokens.get("error_description") or tokens.get("message")
                        or f"Token request failed ({status})", 401 if rejected else 502)
    status, _, body = fetch(opener, TIER_INFO, headers={
        "User-Agent": API_UA, "Authorization": "Bearer " + tokens["access_token"]})
    tier = as_json(body)
    if status != 200 or "tier" not in tier:
        raise ApiError(f"Could not get account tier ({status})", 502)
    return {
        "access_token": tokens["access_token"],
        "refresh_token": tokens.get("refresh_token"),
        "expires_in": tokens.get("expires_in", 3600),
        "hardware_id": data["hardware_id"],
        "tier": tier["tier"],
        "account_id": tier["account_id"],
    }


# Blink's sign-in session and CSRF cookies outlive the login (blink-public-session,
# csrf-protection); replaying them makes the next sign-in fail, so they're never remembered.
SESSION_COOKIE = re.compile(r"sess|csrf", re.I)


def _remember_paths():
    return os.path.join(REMEMBER_DIR, "device.json"), os.path.join(REMEMBER_DIR, "cookies.lwp")


class Browser:
    """The browser making an /auth/ request: the device it remembers (public proxy only) and
    the DEVICE_COOKIE to send back, if any ("" clears it)."""

    def __init__(self, cookie_header=None, path="/auth/", user=None):
        self.path = path
        self.user = user  # who the login in front of the proxy says this is (X-Remote-User)
        self.set_device = None
        self.device = None
        for part in (cookie_header or "").split(";"):
            name, _, value = part.strip().partition("=")
            if name == DEVICE_COOKIE and value:
                try:
                    device = json.loads(base64.urlsafe_b64decode(value + "=" * (-len(value) % 4)))
                except ValueError:
                    continue
                if isinstance(device, dict) and isinstance(device.get("cookies"), list):
                    self.device = device

    def set_cookie_header(self):
        if self.set_device is None:
            return None
        attrs = f"Path={self.path}; HttpOnly; Secure; SameSite=Strict"
        if not self.set_device:
            return f"{DEVICE_COOKIE}=; Max-Age=0; {attrs}"
        return f"{DEVICE_COOKIE}={self.set_device}; Max-Age=31536000; {attrs}"


def _saved_cookies(jar):
    """Blink's persistent device cookies in jar, as plain dicts."""
    return [{"name": c.name, "value": c.value, "domain": c.domain, "path": c.path,
             "secure": c.secure, "expires": c.expires}
            for c in jar if not c.discard and not SESSION_COOKIE.search(c.name)]


def _load_cookies(jar, saved):
    for d in saved:
        try:
            domain = str(d["domain"])
            jar.set_cookie(http.cookiejar.Cookie(
                0, str(d["name"]), str(d["value"]), None, False, domain, True,
                domain.startswith("."), str(d["path"]), True, bool(d["secure"]),
                int(d["expires"]) if d.get("expires") else None, False, None, None, {}))
        except (KeyError, TypeError, ValueError):
            continue  # a mangled cookie is just not sent


def remembered_device(email, browser=None):
    """The saved device for this email, or None. Public: the one in browser's cookie."""
    if PUBLIC:
        device = browser.device if browser else None
    else:
        device_file, _ = _remember_paths()
        try:
            with open(device_file) as f:
                device = json.load(f)
        except (OSError, ValueError):
            return None
    if not isinstance(device, dict) or str(device.get("email", "")).lower() != email.lower():
        return None
    return device


def forget_device(browser=None):
    if PUBLIC:
        if browser and browser.device:
            browser.set_device = ""
        return
    for path in _remember_paths():
        try:
            os.remove(path)
        except FileNotFoundError:
            pass


class OAuthLogin:
    """One Authorization Code + PKCE login, with its own cookie jar."""

    def __init__(self, email, hardware_id=None, use_cookies=True, browser=None):
        self.email = email
        self.jar = http.cookiejar.LWPCookieJar()
        self.remembered = remembered_device(email, browser)
        self.used_cookies = False
        if self.remembered:
            hardware_id = self.remembered.get("hardware_id")
            if use_cookies and PUBLIC:
                _load_cookies(self.jar, self.remembered["cookies"])
            elif use_cookies:
                try:
                    self.jar.load(_remember_paths()[1])
                except (OSError, http.cookiejar.LoadError):
                    pass
            for c in [c for c in self.jar if SESSION_COOKIE.search(c.name)]:
                self.jar.clear(c.domain, c.path, c.name)  # files saved before this filter existed
            self.used_cookies = len(self.jar) > 0
        try:
            self.hardware_id = str(uuid.UUID(hardware_id)).upper()
        except (TypeError, ValueError):
            self.hardware_id = str(uuid.uuid4()).upper()  # Blink wants a UUID
        self.verifier = base64.urlsafe_b64encode(secrets.token_bytes(32)).decode().rstrip("=")
        self.challenge = base64.urlsafe_b64encode(
            hashlib.sha256(self.verifier.encode()).digest()).decode().rstrip("=")
        self.follow = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))
        self.nofollow = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar), NoRedirect)
        self.csrf = None
        self.created = time.time()

    def remember(self, browser=None):
        """Save hardware_id and Blink's persistent cookies (owner-only files; public: in
        browser's cookie)."""
        if PUBLIC:
            if browser is None:
                return
            value = base64.urlsafe_b64encode(json.dumps({
                "email": self.email, "hardware_id": self.hardware_id,
                "cookies": _saved_cookies(self.jar)}, separators=(",", ":")).encode()).decode().rstrip("=")
            if len(value) > DEVICE_COOKIE_MAX:
                print(f"Blink's device cookies are too big to remember ({len(value)} bytes)",
                      file=sys.stderr)
                forget_device(browser)
                return
            browser.set_device = value
            return
        os.makedirs(REMEMBER_DIR, mode=0o700, exist_ok=True)
        device_file, cookie_file = _remember_paths()
        old = os.umask(0o077)
        try:
            with open(device_file, "w") as f:
                json.dump({"email": self.email, "hardware_id": self.hardware_id}, f)
            keep = http.cookiejar.LWPCookieJar()
            for c in self.jar:
                if not SESSION_COOKIE.search(c.name):
                    keep.set_cookie(c)
            keep.save(cookie_file)  # persistent device cookies only
        finally:
            os.umask(old)

    def _form_headers(self):
        return {"User-Agent": BROWSER_UA, "Accept": "*/*", "Origin": OAUTH_BASE,
                "Referer": OAUTH_SIGNIN, "Content-Type": "application/x-www-form-urlencoded"}

    def start(self, password, browser=None):
        """Return tokens, or None if a 2FA pin is needed."""
        self.browser = browser
        params = urlencode({
            "app_brand": "blink", "app_version": "50.1", "client_id": OAUTH_CLIENT_ID,
            "code_challenge": self.challenge, "code_challenge_method": "S256",
            "device_brand": "Apple", "device_model": "iPhone16,1", "device_os_version": "26.1",
            "hardware_id": self.hardware_id, "redirect_uri": OAUTH_REDIRECT_URI,
            "response_type": "code", "scope": OAUTH_SCOPE})
        page = {"User-Agent": BROWSER_UA, "Accept": HTML_ACCEPT, "Accept-Language": "en-US,en;q=0.9"}
        status, _, _ = fetch(self.follow, f"{OAUTH_AUTHORIZE}?{params}", headers=page)
        if status != 200:
            raise ApiError(f"Authorize request failed ({status})", 502)

        status, _, body = fetch(self.follow, OAUTH_SIGNIN, headers=page)
        parser = CsrfParser()
        parser.feed(body.decode("utf-8", "replace"))
        if status != 200 or not parser.token:
            raise ApiError(f"Could not load Blink sign-in page ({status})", 502)
        self.csrf = parser.token

        status, _, body = fetch(self.nofollow, OAUTH_SIGNIN, {
            "username": self.email, "password": password, "csrf-token": self.csrf},
            self._form_headers())
        resp = as_json(body)
        # Signed in without a PIN: blinkpy expects a redirect, but for a remembered device
        # Blink answers 201 (seen 2026-11-21), like the 2FA verify step does.
        if status in (200, 201, 301, 302, 303, 307, 308):
            tokens = self.finish()
            if self.remembered:
                self.remember(self.browser)  # keep Blink's refreshed cookies
            return tokens
        if status == 412 or (status == 202 and (resp.get("tsv_state") or resp.get("tsv_methods")
                                                 or resp.get("next_time_in_secs"))):
            return None
        raise ApiError(resp.get("message") or resp.get("error_description")
                       or f"Blink rejected the sign-in ({status}); check email and password")

    def verify(self, pin, remember=False, browser=None):
        status, _, body = fetch(self.follow, OAUTH_2FA_VERIFY, {
            "2fa_code": pin, "csrf-token": self.csrf, "remember_me": "true" if remember else "false"},
            self._form_headers())
        if status != 201 or as_json(body).get("status") != "auth-completed":
            raise ApiError(as_json(body).get("message") or "Invalid pin")
        tokens = self.finish()
        if remember:
            self.remember(browser)
        elif self.remembered:
            forget_device(browser)  # remembering didn't spare this pin and the box was unticked
        return tokens

    def finish(self):
        status, headers, _ = fetch(self.nofollow, OAUTH_AUTHORIZE, headers={
            "User-Agent": BROWSER_UA, "Accept": "*/*", "Referer": OAUTH_SIGNIN})
        code = parse_qs(urlsplit(headers.get("Location", "")).query).get("code", [None])[0]
        if status not in (301, 302, 303, 307, 308) or not code:
            raise ApiError(f"No authorization code from Blink ({status})", 502)
        return exchange({
            "app_brand": "blink", "client_id": OAUTH_CLIENT_ID, "code": code,
            "code_verifier": self.verifier, "grant_type": "authorization_code",
            "hardware_id": self.hardware_id, "redirect_uri": OAUTH_REDIRECT_URI,
            "scope": OAUTH_SCOPE})


def viewer_version(root):
    """Short git commit id of the viewer: VERSION if present, else git, else "unknown"."""
    try:
        with open(os.path.join(root, "VERSION")) as f:
            return f.read().strip() or "unknown"
    except OSError:
        pass
    try:
        out = subprocess.run(["git", "-C", root, "rev-parse", "--short", "HEAD"],
                             capture_output=True, text=True, timeout=5)
        return out.stdout.strip() or "unknown"
    except (OSError, subprocess.SubprocessError):
        return "unknown"


def _last_login_path():
    return os.path.join(REMEMBER_DIR, "last-login.json")


def save_last_login(email):
    """Remember the last email that signed in, to prefill the login form."""
    if PUBLIC:
        return
    os.makedirs(REMEMBER_DIR, mode=0o700, exist_ok=True)
    old = os.umask(0o077)
    try:
        with open(_last_login_path(), "w") as f:
            json.dump({"email": email}, f)
    finally:
        os.umask(old)


def auth_last_login(req=None):
    if ACCOUNT_FILE:
        return {"shared": True}
    if PUBLIC:
        return {"public": True}
    email = None
    for path in (_last_login_path(), _remember_paths()[0]):  # fall back to a remembered device
        try:
            with open(path) as f:
                email = json.load(f).get("email")
        except (OSError, ValueError):
            continue
        if email:
            break
    return {"email": email} if email else {}


def count_sign_in(client):
    """Count a sign-in attempt, or raise ApiError if there have been too many."""
    now = time.time()
    with sign_ins_lock:
        sign_ins[:] = [s for s in sign_ins if now - s[0] < SIGN_IN_WINDOW]
        if len(sign_ins) >= MAX_SIGN_INS_ALL or sum(c == client for _, c in sign_ins) >= MAX_SIGN_INS:
            raise ApiError("Too many sign-in attempts; try again in a few minutes", 429)
        sign_ins.append((now, client))


def auth_login(req, browser=None):
    if not req.get("email") or not req.get("password"):
        raise ApiError("Email and password are required", 400)
    email = req["email"].strip()
    login = OAuthLogin(email, req.get("hardware_id"), browser=browser)
    try:
        tokens = login.start(req["password"], browser)
    except ApiError:
        if not login.used_cookies:
            raise
        # Remembered cookies must never lock anyone out: retry once without them.
        print("Sign-in with remembered cookies failed; retrying without them", file=sys.stderr)
        login = OAuthLogin(email, req.get("hardware_id"), use_cookies=False, browser=browser)
        tokens = login.start(req["password"], browser)
    if tokens:
        save_last_login(email)
        return share(tokens, email)
    sid = secrets.token_urlsafe(16)
    with pending_lock:
        now = time.time()
        for k in [k for k, v in pending.items() if now - v.created > PENDING_TTL]:
            del pending[k]
        while len(pending) >= MAX_PENDING:
            del pending[min(pending, key=lambda k: pending[k].created)]
        pending[sid] = login
    return {"2fa_required": True, "session": sid}


def auth_verify(req, browser=None):
    with pending_lock:
        login = pending.get(req.get("session"))
    if not login or time.time() - login.created > PENDING_TTL:
        raise ApiError("Login expired, sign in again")
    tokens = login.verify(str(req.get("pin", "")).strip(), bool(req.get("remember")), browser)
    save_last_login(login.email)
    with pending_lock:
        pending.pop(req.get("session"), None)
    return share(tokens, login.email)


def auth_refresh(req):
    if not req.get("refresh_token") or not req.get("hardware_id"):
        raise ApiError("refresh_token and hardware_id are required", 400)
    return exchange({
        "grant_type": "refresh_token", "refresh_token": req["refresh_token"],
        "client_id": OAUTH_CLIENT_ID, "scope": OAUTH_SCOPE,
        "hardware_id": req["hardware_id"]})


def load_account():
    try:
        with open(ACCOUNT_FILE) as f:
            account = json.load(f)
    except (OSError, ValueError):
        return None
    return account if isinstance(account, dict) and account.get("refresh_token") else None


def save_account(tokens, email):
    """Keep tokens as the shared account (owner-only file, replaced whole); return it."""
    account = dict(tokens, email=email, expires_at=time.time() + tokens["expires_in"])
    account.pop("expires_in")
    old = os.umask(0o077)
    try:
        with open(ACCOUNT_FILE + ".new", "w") as f:
            json.dump(account, f)
        os.replace(ACCOUNT_FILE + ".new", ACCOUNT_FILE)
    finally:
        os.umask(old)
    return account


def clip_labels(req=None):
    """What each clip shows (LABELS_FILE); {} if there is no such file, or not a usable one."""
    try:
        with open(LABELS_FILE) as f:
            labels = json.load(f)
    except (OSError, TypeError, ValueError):
        return {}
    return labels if isinstance(labels, dict) else {}


def account_tokens(account):
    """The shared account as the page gets it: no refresh token."""
    tokens = {k: account[k] for k in ("access_token", "hardware_id", "tier", "account_id", "email")}
    return dict(tokens, refresh_token=None, expires_in=int(account["expires_at"] - time.time()))


def share(tokens, email):
    """A sign-in's tokens for the page; with a shared account, it becomes that account."""
    if not ACCOUNT_FILE:
        return tokens
    with account_lock:
        return account_tokens(save_account(tokens, email))


def renew_account(account):
    try:
        tokens = auth_refresh(account)
    except ApiError as e:
        if e.status == 401:
            os.remove(ACCOUNT_FILE)  # Blink won't take it: the next sign-in replaces it
        raise
    tokens["refresh_token"] = tokens["refresh_token"] or account["refresh_token"]
    return save_account(tokens, account.get("email"))


def auth_account(req, browser):
    """A current access token for the shared account, renewed here when it is near expiry."""
    if not ACCOUNT_FILE or not browser.user:
        raise ApiError("No shared account here", 403)
    with account_lock:
        account = load_account()
        if not account:
            raise ApiError("Sign in to Blink to share it", 404)
        if account.get("expires_at", 0) - time.time() < ACCOUNT_RENEW:
            account = renew_account(account)
        return account_tokens(account)


AUTH_ROUTES = {"/auth/login": auth_login, "/auth/verify": auth_verify,
               "/auth/refresh": auth_refresh, "/auth/account": auth_account}
SIGN_IN_ROUTES = {auth_login, auth_verify}  # these count towards MAX_SIGN_INS
BROWSER_ROUTES = SIGN_IN_ROUTES | {auth_account}  # these also get the request's Browser


# --- Live view: Blink "immis" stream -> ffmpeg -> HLS (mirrors blinkpy livestream.py) ---

LIVE_IDLE = 30  # stop a stream when the player hasn't fetched anything for this long
POLL_FAILURES = 3  # stop a stream when this many command polls in a row fail
LATENCY_PACKET = bytes([0x12, 0x00, 0x00, 0x03, 0xE8, 0x00, 0x00, 0x00, 0x18] + [0] * 24)
streams = {}    # stream id (random, known only to the page that started it) -> LiveStream
streams_lock = threading.Lock()


def immis_auth_header(serial, client_id, conn_id, liveview_token=""):
    """The immis auth packet.  liveview_token is the one Blink's live view response gave
    (blinkpy PR #1309: the Blink app sends it; sent as nulls, some servers close with InvalidToken)."""
    def field(s, size):
        b = s.encode()[:size].ljust(size, b"\x00")
        return len(b).to_bytes(4, "big") + b
    return (bytes([0x00, 0x00, 0x00, 0x28]) + field(serial, 16)
            + int(client_id).to_bytes(4, "big") + bytes([0x01, 0x08])
            + field(liveview_token, 64)
            + field(conn_id, 16) + bytes([0x00, 0x00, 0x00, 0x01]))


MAX_STREAMS = 8  # each is an ffmpeg
MAX_PACKET = 1024 * 1024  # bytes; real ones are a few KB
LIVE_PORTS = {443}  # the only ports a live view server may be on


def check_token(token):
    """Raise ApiError unless Blink accepts this access token."""
    status, _, _ = fetch(opener, TIER_INFO, headers={
        "User-Agent": API_UA, "Authorization": "Bearer " + token})
    if status != 200:
        rejected = 400 <= status < 500 and status != 429
        raise ApiError("Sign in to Blink first" if rejected else f"Could not check the sign-in ({status})",
                       401 if rejected else 502)


def live_address(target):
    """(ip, port) of a live view server.  The page says which server, so this refuses any
    that isn't on the internet (this machine, the LAN...).  Connect to the address returned,
    not the name, which could resolve differently the next time."""
    refused = ApiError("Live view server not allowed", 400)
    try:
        port = target.port or 443
        found = socket.getaddrinfo(target.hostname, port, type=socket.SOCK_STREAM)
    except (OSError, ValueError) as e:  # ValueError: a bad port or name
        print(f"Live view server {target.netloc!r}: {e}", file=sys.stderr)
        raise refused
    ips = [ipaddress.ip_address(info[4][0].split("%")[0]) for info in found]
    ips = [getattr(ip, "ipv4_mapped", None) or ip for ip in ips]
    if port not in LIVE_PORTS or not all(ip.is_global and not ip.is_multicast for ip in ips):
        print(f"Live view server {target.netloc!r} refused", file=sys.stderr)
        raise refused
    return str(ips[0]), port


class LiveStream:
    def __init__(self, req):
        self.id = secrets.token_urlsafe(16)
        self.camera_id = str(int(req["camera_id"]))
        self.network_id = str(int(req["network_id"]))
        self.command_id = req.get("command_id")
        self.poll_every = max(int(req.get("polling_interval") or 15), 5)
        self.serial = str(req.get("serial") or "")
        self.liveview_token = str(req.get("liveview_token") or "")
        self.token = str(req["token"])
        self.base = f"https://rest-{req['region']}.immedia-semi.com"
        if not ALLOWED_HOST.search(urlsplit(self.base).hostname or ""):
            raise ApiError("Bad region", 400)
        self.target = urlsplit(str(req["server"]))
        if self.target.scheme != "immis" or not self.target.hostname:
            raise ApiError(f"Unsupported live view server: {req['server']}", 502)
        if not self.serial:
            raise ApiError("Camera serial number unknown", 400)
        self.conn_id = self.target.path.split("/")[-1].split("__")[0]
        self.client_id = int(parse_qs(self.target.query).get("client_id", ["0"])[0])
        if not 0 <= self.client_id < 2 ** 32:
            raise ApiError("Bad client_id", 400)
        self.address = live_address(self.target)
        self.dir = tempfile.mkdtemp(prefix=f"bling-live-{self.camera_id}-")
        self.stop_event = threading.Event()
        self.ready = threading.Event()  # playlist exists; idle timeout applies from here
        self.last_access = time.time()
        self.sock = None
        self.ffmpeg = None

    def start(self):
        try:
            self.ffmpeg = subprocess.Popen(
                ["ffmpeg", "-loglevel", "error", "-fflags", "+genpts", "-f", "mpegts", "-i", "pipe:0",
                 "-c:v", "copy", "-c:a", "aac", "-f", "hls", "-hls_time", "1", "-hls_list_size", "6",
                 "-hls_flags", "delete_segments+omit_endlist", os.path.join(self.dir, "index.m3u8")],
                stdin=subprocess.PIPE)
        except FileNotFoundError:
            self.cleanup()
            raise ApiError("Live view needs ffmpeg installed", 500)

        ctx = ssl.create_default_context()
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE  # Blink's immis servers aren't publicly verifiable (blinkpy does the same)
        try:
            self.sock = socket.create_connection(self.address, timeout=15)
            self.sock = ctx.wrap_socket(self.sock, server_hostname=self.target.hostname)
            self.sock.sendall(immis_auth_header(self.serial, self.client_id, self.conn_id, self.liveview_token))
        except OSError as e:
            self.stop()
            print(f"Cannot connect to live view server: {e}", file=sys.stderr)
            raise ApiError("Cannot connect to live view server", 502)

        threading.Thread(target=self.pump, daemon=True).start()
        threading.Thread(target=self.poll, daemon=True).start()

        playlist = os.path.join(self.dir, "index.m3u8")
        deadline = time.time() + 25
        while time.time() < deadline and not self.stop_event.is_set():
            if os.path.exists(playlist):
                self.last_access = time.time()
                self.ready.set()
                return
            time.sleep(0.25)
        self.stop()
        raise ApiError("Camera didn't start streaming", 504)

    def pump(self):
        """Read immis packets, feed MPEG-TS payloads to ffmpeg, and send keep-alives."""
        buf = bytearray()
        seq = 0
        next_stats = next_keepalive = 0.0
        self.sock.settimeout(0.5)
        try:
            while not self.stop_event.is_set():
                now = time.time()
                if now >= next_keepalive:
                    seq += 1
                    self.sock.sendall(bytes([0x0A]) + seq.to_bytes(4, "big") + bytes(4))
                    next_keepalive = now + 10
                if now >= next_stats:
                    self.sock.sendall(LATENCY_PACKET)
                    next_stats = now + 1
                if self.ready.is_set() and now - self.last_access > LIVE_IDLE:
                    break
                try:
                    chunk = self.sock.recv(65536)
                except socket.timeout:
                    continue
                if not chunk:
                    break
                buf += chunk
                while len(buf) >= 9:
                    msgtype = buf[0]
                    length = int.from_bytes(buf[5:9], "big")
                    if length > MAX_PACKET:
                        print(f"Live view packet of {length} bytes; stopping", file=sys.stderr)
                        return
                    if len(buf) < 9 + length:
                        break
                    payload = bytes(buf[9:9 + length])
                    del buf[:9 + length]
                    if msgtype == 0x00 and payload[:1] == b"\x47":
                        self.ffmpeg.stdin.write(payload)
        except (OSError, ValueError):
            pass
        finally:
            self.stop()

    def poll(self):
        """Keep Blink's liveview command alive; mark it done when the stream ends."""
        if not self.command_id:
            return
        url = f"{self.base}/network/{self.network_id}/command/{self.command_id}"
        headers = {"Authorization": "Bearer " + self.token, "User-Agent": API_UA}
        failures = 0
        try:
            while failures < POLL_FAILURES and not self.stop_event.wait(self.poll_every):
                try:
                    status, _, body = fetch(opener, url, headers=headers)
                except ApiError:
                    status, body = 502, b""
                reply = as_json(body)
                if status != 200 or not isinstance(reply, dict):
                    failures += 1  # the video may well still be flowing (blinkpy PR #1387)
                    continue
                failures = 0
                cmd = next((c for c in reply.get("commands") or []
                            if str(c.get("id")) == str(self.command_id)), None)
                if cmd and cmd.get("state_condition") not in ("new", "running"):
                    break
        finally:
            self.stop()
            try:
                fetch(opener, url + "/done/", b"", headers, method="POST")
            except ApiError:
                pass

    def stop(self):
        if self.stop_event.is_set():
            return
        self.stop_event.set()
        with streams_lock:
            streams.pop(self.id, None)
        if self.sock:
            try:
                self.sock.close()
            except OSError:
                pass
        if self.ffmpeg:
            try:
                self.ffmpeg.stdin.close()
            except OSError:
                pass
            try:
                self.ffmpeg.wait(5)
            except subprocess.TimeoutExpired:
                self.ffmpeg.kill()
        self.cleanup()

    def cleanup(self):
        shutil.rmtree(self.dir, ignore_errors=True)


def live_start(req):
    for k in ("camera_id", "network_id", "server", "token", "region"):
        if not req.get(k):
            raise ApiError(f"{k} is required", 400)
    check_token(str(req["token"]))
    stream = LiveStream(req)
    with streams_lock:
        full = len(streams) >= MAX_STREAMS
        if not full:
            streams[stream.id] = stream
    if full:
        stream.cleanup()
        raise ApiError("Too many live views at once; try again later", 503)
    try:
        stream.start()
    except BaseException:
        stream.stop()  # whatever went wrong, leave no ffmpeg, connection or files behind
        raise
    return {"camera_id": int(stream.camera_id), "stream": stream.id,
            "url": f"live/{stream.id}/index.m3u8"}


def live_stop(req):
    with streams_lock:
        stream = streams.get(str(req.get("stream")))
    if stream:
        stream.stop()
    return {"stopped": bool(stream)}


JSON_ROUTES = dict(AUTH_ROUTES, **{"/live/start": live_start, "/live/stop": live_stop})


class Handler(SimpleHTTPRequestHandler):
    timeout = 60  # seconds a client may leave the connection waiting for it

    def client(self):
        """Who is asking, for count_sign_in: an IPv4 address or an IPv6 /64 (one household's).
        Behind a reverse proxy, the last address in X-Forwarded-For is the one it added;
        any before that are whatever the client sent."""
        address = (self.headers.get("X-Forwarded-For") or "").split(",")[-1].strip()
        try:
            ip = ipaddress.ip_address(address or self.client_address[0])
        except ValueError:
            return address
        return str(ip if ip.version == 4 else ipaddress.ip_network((ip, 64), strict=False))

    def body(self, limit):
        """The request's body, if it has one and it is no longer than limit."""
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = -1
        if length < 0:
            raise ApiError("Bad Content-Length", 400)
        if length > limit:
            raise ApiError("Request too big", 413)
        return self.rfile.read(length) if length else b""

    def _is_relay(self):
        return re.match(r"^/https?:/", self.path) is not None

    def _relay_url(self):
        # A reverse proxy may merge the "//" after the scheme (Apache's MergeSlashes).
        return re.sub(r"^/(https?):/+", r"\1://", self.path)

    # The viewer's own files: the browser may keep them but must check they're current
    # (a 304 if so), so a page reloaded after publishing runs what /version says.
    static = False

    def end_headers(self):
        if self.static:
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def do_GET(self):
        self.static = False
        if self._is_relay():
            self.relay()
        elif self.path == "/auth/last-login":
            self.json_route(auth_last_login)
        elif self.path == "/labels":
            self.json_route(clip_labels)
        elif self.path == "/version":
            self.version()
        elif self.path.startswith("/live/"):
            self.live_file()
        else:
            self.static = True
            super().do_GET()

    def list_directory(self, path):
        """A folder without an index.html: not found, rather than a list of its files."""
        self.send_error(404)

    def do_HEAD(self):
        self.static = not self._is_relay()
        self.relay() if self._is_relay() else super().do_HEAD()

    def prefix(self):
        """Path the viewer is mounted at behind a reverse proxy (X-Forwarded-Prefix), or ""."""
        p = (self.headers.get("X-Forwarded-Prefix") or "").rstrip("/")
        return p if re.match(r"^(/[\w.-]+)*$", p) else ""

    def version(self):
        data = viewer_version(self.directory).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def live_file(self):
        m = re.match(r"^/live/([\w-]+)/([\w.-]+\.(m3u8|ts))(\?.*)?$", self.path)
        with streams_lock:
            stream = streams.get(m.group(1)) if m else None
        path = os.path.join(stream.dir, m.group(2)) if stream else None
        try:
            with open(path, "rb") as f:
                data = f.read()
        except (OSError, TypeError):
            self.send_error(404)
            return
        stream.last_access = time.time()
        self.send_response(200)
        self.send_header("Content-Type", "application/vnd.apple.mpegurl" if m.group(3) == "m3u8"
                         else "video/mp2t")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_request(self, code="-", size="-"):
        if self.command == "GET" and self.path.startswith("/live/") and str(code).startswith("2"):
            return  # don't log every HLS segment fetch
        super().log_request(code, size)

    def do_POST(self):
        if self.path in JSON_ROUTES:
            self.json_route(JSON_ROUTES[self.path])
        elif self._is_relay():
            self.relay()
        else:
            self.send_error(405)

    def do_PUT(self):
        self.relay() if self._is_relay() else self.send_error(405)

    do_DELETE = do_PATCH = do_PUT

    def json_route(self, fn):
        browser = Browser(self.headers.get("Cookie"), self.prefix() + "/auth/",
                          self.headers.get("X-Remote-User"))
        try:
            req = json.loads(self.body(MAX_JSON) or b"{}")
            if not isinstance(req, dict):
                raise ValueError
            if fn in SIGN_IN_ROUTES:
                count_sign_in(self.client())
            status, result = 200, fn(req, browser) if fn in BROWSER_ROUTES else fn(req)
        except ValueError:
            status, result = 400, {"message": "Bad JSON"}
        except ApiError as e:
            status, result = e.status, {"message": str(e)}
            self.log_message("%s failed: %s", self.path, e)  # message only; never the request body
        data = json.dumps(result).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        if browser.set_cookie_header():
            self.send_header("Set-Cookie", browser.set_cookie_header())
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    # Blink's markup types that a browser would run as a page on this origin.
    ACTIVE_TYPES = re.compile(r"html|xml|svg", re.I)

    def _relay_header(self, k, v):
        """A Blink response header as sent on to the page, or None to drop it."""
        if k in DROP_RESPONSE or k.startswith("access-control-"):
            return None
        if re.search(r"[\r\n]", v):
            return None  # a folded or forged value would split the response (CWE-113)
        if k == "location" and re.match(r"^https?://", v):
            return self.prefix() + "/" + v
        if k == "content-type" and self.ACTIVE_TYPES.search(v):
            return "text/plain; charset=utf-8"  # the page only wants JSON and media
        return v

    def relay(self):
        url = self._relay_url()
        host = urlsplit(url).hostname or ""
        if urlsplit(url).scheme not in RELAY_SCHEMES:
            self.send_error(403, "Only https is relayed")
            return
        if not ALLOWED_HOST.search(host):
            self.send_error(403, f"Host not allowed: {host}")
            return

        try:
            body = self.body(MAX_RELAY) or None
        except ApiError as e:
            self.send_error(e.status, str(e))
            return
        # The page sends Blink's token as X-Blink-Authorization, so that Authorization can
        # carry a reverse proxy's basic auth; that, and X-Forwarded-*, never go to Blink.
        headers = {k: v for k, v in self.headers.items()
                   if k.lower() not in DROP_REQUEST
                   and not k.lower().startswith(("sec-", "x-forwarded-"))}
        if self.headers.get("X-Blink-Authorization"):
            headers["Authorization"] = self.headers["X-Blink-Authorization"]
        req = urllib.request.Request(url, data=body, headers=headers, method=self.command)

        try:
            resp = opener.open(req, timeout=60)
        except urllib.error.HTTPError as e:
            resp = e  # non-2xx: pass status and body through unchanged
        except Exception as e:
            self.send_error(502, f"Upstream error: {e}")
            return

        with resp:
            data = resp.read()
            self.log_request(resp.status, len(data))  # include the body size in the log
            if body and urlsplit(url).path.endswith("/media/delete"):
                # Which clips went: their ids aren't secret, and the log is the only record.
                ids = re.search(rb'"media_list"\s*:\s*\[([^\]]*)\]', body)
                self.log_message("  deleted media: %s",
                                 ids.group(1).decode("ascii", "replace") if ids else "(no media_list)")
            if DEBUG and "json" in (resp.headers.get("Content-Type") or "") and len(data) <= 2000:
                self.log_message("  body: %s", data.decode("utf-8", "replace"))
            self.send_response_only(resp.status)
            self.send_header("Server", self.version_string())
            self.send_header("Date", self.date_time_string())
            for k, v in resp.headers.items():
                v = self._relay_header(k.lower(), v)
                if v is not None:
                    self.send_header(k, v)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(data)


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 3000
    root = os.path.dirname(os.path.abspath(__file__))
    server = ThreadingHTTPServer(("127.0.0.1", port), partial(Handler, directory=root))
    print(f"bling-viewer on http://localhost:{port}/")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
