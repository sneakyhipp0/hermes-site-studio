"""Google Search Console for Site Studio, signed in as the owner's "robot" (a Google service account).

Used two ways:
  * imported by the dashboard backend (plugin_api.py), which decrypts the key and passes it in;
  * run by set-google-robot.ps1 to check a new key before it is kept:
        python gsc.py check   < key.json      prints {"ok": true, "email": ..., "sites": [...]} or {"error": ...}

The key and the access tokens are never printed, logged or written anywhere by this file.
Read-only (webmasters.readonly) for everything except submitting a sitemap, which the owner presses.
"""
from __future__ import annotations

import json
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

READ = "https://www.googleapis.com/auth/webmasters.readonly"
WRITE = "https://www.googleapis.com/auth/webmasters"
VERIFY = "https://www.googleapis.com/auth/siteverification"
WM = "https://www.googleapis.com/webmasters/v3"
SV = "https://www.googleapis.com/siteVerification/v1"
INSPECT = "https://searchconsole.googleapis.com/v1/urlInspection/index:inspect"

_tokens: dict[tuple[str, str], tuple[str, float]] = {}  # (robot email, scope) -> (token, expires at)
_tok_lock = threading.Lock()


class GscError(Exception):
    """A plain-English problem the owner can act on (never contains the key or a token)."""

    def __init__(self, message: str, status: int = 0):
        super().__init__(message)
        self.status = status


def valid_key(info) -> str | None:
    """Why this is not a usable service-account key, or None when it looks right."""
    if not isinstance(info, dict):
        return "That file is not a Google key (it is not JSON)."
    if info.get("type") != "service_account":
        return "That file is not a service-account key (Google's key for a robot account). Download the JSON key from the service account's Keys tab."
    if not str(info.get("client_email") or "").endswith(".iam.gserviceaccount.com"):
        return "That key has no robot email address in it."
    if "PRIVATE KEY" not in str(info.get("private_key") or ""):
        return "That key has no private key in it."
    return None


def _token(info: dict, write: bool = False, scope: str | None = None) -> str:
    scope = scope or (WRITE if write else READ)
    k = (info["client_email"], scope)
    with _tok_lock:
        tok = _tokens.get(k)
        if tok and tok[1] - 120 > time.time():
            return tok[0]
    try:
        from google.oauth2 import service_account
        import google.auth.transport.requests as gtr
        creds = service_account.Credentials.from_service_account_info(info, scopes=[scope])
        creds.refresh(gtr.Request())
    except (ValueError, TypeError, IndexError):  # the private key itself is damaged
        raise GscError("The robot's key could not be read (it may be damaged or incomplete). Download a new JSON key and run set-google-robot.ps1 again.") from None
    except Exception as e:  # noqa: BLE001  (google-auth raises several kinds; never echo them: they can quote the request)
        name = type(e).__name__
        if "RefreshError" in name:
            raise GscError("Google turned the robot's key down. It may have been deleted in Google Cloud: make a new key and run set-google-robot.ps1 again.") from None
        raise GscError("Studio could not reach Google to sign in. Check the internet connection and try again.") from None
    # google-auth's expiry is a naive UTC datetime (.timestamp() would read it as local time)
    import calendar
    exp = calendar.timegm(creds.expiry.utctimetuple()) if getattr(creds, "expiry", None) else time.time() + 3000
    with _tok_lock:
        _tokens[k] = (creds.token, exp)
    return creds.token


def call(info: dict, method: str, url: str, body: dict | None = None, write: bool = False, timeout: int = 40,
         scope: str | None = None):
    """One Search Console (or Site Verification) API call. Returns the parsed JSON (or {}). Raises GscError with a
    plain message."""
    req = urllib.request.Request(url, method=method, data=None if body is None else json.dumps(body).encode("utf-8"),
                                 headers={"Authorization": f"Bearer {_token(info, write, scope)}", "Content-Type": "application/json",
                                          "User-Agent": "SiteStudio/1.0"})
    verifying = url.startswith(SV)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
            return json.loads(raw) if raw.strip() else {}
    except urllib.error.HTTPError as e:
        try:
            msg = str((json.loads(e.read() or b"{}").get("error") or {}).get("message") or "")
        except ValueError:
            msg = ""
        if e.code == 401:
            with _tok_lock:
                _tokens.clear()
            raise GscError("Google did not accept the robot's sign-in. Try again; if it keeps happening, make a new key and run set-google-robot.ps1.", 401) from None
        if verifying and e.code == 403 and ("has not been used" in msg.lower() or "is disabled" in msg.lower()):
            raise GscError("The Site Verification API is switched off in the robot's Google Cloud project. In Google Cloud: APIs & Services → Library → \"Google Site Verification API\" → Enable, wait a minute, then try again.", 403) from None
        if verifying and e.code in (400, 403):
            # never Google's own wording; the usual cause is the file not (yet) being on the live site
            raise GscError("Google could not confirm the robot's file on the live site. Check that the site was published with the file (open the file's address in a browser: it should show one line starting google-site-verification), then try again.", e.code) from None
        if e.code == 403 and ("has not been used" in msg.lower() or "is disabled" in msg.lower()):
            raise GscError("The Search Console API is switched off in the robot's Google Cloud project. In Google Cloud: APIs & Services → Library → \"Google Search Console API\" → Enable.", 403) from None
        if e.code == 403:
            raise GscError("The robot has no access to this site in Search Console. In Search Console: this site → Settings → Users and permissions → Add user → the robot's email, with \"Full\" permission.", 403) from None
        if e.code == 404:
            raise GscError("Search Console does not know this site (or this page) under that address.", 404) from None
        if e.code == 429:
            raise GscError("Google's daily limit for Search Console checks was reached. Try again tomorrow.", 429) from None
        if e.code == 400:
            # never Google's own wording: it is not shown anywhere, whatever it contains
            raise GscError("Google could not use that request. If it keeps happening, check that this site's address in Search Console matches the live site.", 400) from None
        raise GscError(f"Google's Search Console answered with error {e.code}. Try again in a few minutes.", e.code) from None
    except (urllib.error.URLError, TimeoutError, OSError):
        raise GscError("Studio could not reach Google. Check the internet connection and try again.") from None


def site_path(prop: str) -> str:
    return urllib.parse.quote(prop, safe="")


def sites(info: dict) -> list[dict]:
    """Every Search Console property the robot can see: [{siteUrl, permissionLevel}]."""
    return list(call(info, "GET", f"{WM}/sites").get("siteEntry") or [])


def search(info: dict, prop: str, start: str, end: str, dims: list[str] | None = None, limit: int = 10) -> list[dict]:
    body = {"startDate": start, "endDate": end, "rowLimit": limit, "dataState": "final"}
    if dims:
        body["dimensions"] = dims
    return list(call(info, "POST", f"{WM}/sites/{site_path(prop)}/searchAnalytics/query", body).get("rows") or [])


def sitemaps(info: dict, prop: str) -> list[dict]:
    return list(call(info, "GET", f"{WM}/sites/{site_path(prop)}/sitemaps").get("sitemap") or [])


def submit_sitemap(info: dict, prop: str, feed: str) -> None:
    call(info, "PUT", f"{WM}/sites/{site_path(prop)}/sitemaps/{site_path(feed)}", write=True)


def delete_sitemap(info: dict, prop: str, feed: str) -> None:
    """Takes a sitemap address off Search Console's list (and its report); Google may still visit the file, and no page leaves Google."""
    call(info, "DELETE", f"{WM}/sites/{site_path(prop)}/sitemaps/{site_path(feed)}", write=True)


def verification_file(info: dict, site: str) -> str:
    """The name of the file (googleXXXXXXXXXXXXXXXX.html) that proves the ROBOT owns `site` (a URL-prefix address
    such as https://www.example.com/). Asking for it changes nothing at Google."""
    out = call(info, "POST", f"{SV}/token", {"site": {"type": "SITE", "identifier": site}, "verificationMethod": "FILE"},
               scope=VERIFY)
    name = str(out.get("token") or "")
    if not (name.startswith("google") and name.endswith(".html")):
        raise GscError("Google did not give a verification file name. Try again in a few minutes.")
    return name


def verify_owner(info: dict, site: str) -> list[str]:
    """Google checks the robot's file on the live site; on success the robot is a verified owner of `site`.
    Returns the site's verified owners (emails)."""
    out = call(info, "POST", f"{SV}/webResource?verificationMethod=FILE",
               {"site": {"type": "SITE", "identifier": site}}, scope=VERIFY)
    return [str(o) for o in out.get("owners") or []]


def add_site(info: dict, site: str) -> None:
    """Add `site` to the robot's own Search Console list (it then shows there with the robot as owner)."""
    call(info, "PUT", f"{WM}/sites/{site_path(site)}", write=True)


def inspect(info: dict, prop: str, url: str) -> dict:
    out = call(info, "POST", INSPECT, {"inspectionUrl": url, "siteUrl": prop, "languageCode": "en-US"})
    return (out.get("inspectionResult") or {}).get("indexStatusResult") or {}


if __name__ == "__main__":
    if sys.argv[1:] != ["check"]:
        print(__doc__)
        sys.exit(2)
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except (AttributeError, ValueError):
        pass
    try:
        # PowerShell may put a byte-order mark in front of what it pipes in
        key = json.loads(sys.stdin.buffer.read().decode("utf-8-sig", errors="replace").lstrip("\ufeff"))
    except ValueError:
        key = None
    why = valid_key(key)
    if why:
        print(json.dumps({"error": why}))
        sys.exit(1)
    try:
        found = sites(key)
    except GscError as e:
        # a brand-new key can take a minute to work; say so instead of only "turned down"
        print(json.dumps({"error": str(e), "email": key["client_email"]}))
        sys.exit(1)
    print(json.dumps({"ok": True, "email": key["client_email"],
                      "sites": [f"{s.get('siteUrl')} ({s.get('permissionLevel')})" for s in found]}))
