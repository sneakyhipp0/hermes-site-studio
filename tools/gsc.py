"""Google Search Console for Site Studio, as the owner's own Google account.

Imported by the dashboard backend (plugin_api.py). Every call goes through Hermes: plugin.yaml declares the owner's
OAuth client under `oauth:` (id "google"), the owner signs in once with `hermes auth add site-studio:google`, and
credentialed_provider_request attaches the token. This file never sees a key or a token.
Read-only for everything except sending or removing a sitemap and verifying a site, which the owner presses.
"""
from __future__ import annotations

import urllib.parse

WM = "https://www.googleapis.com/webmasters/v3"
SV = "https://www.googleapis.com/siteVerification/v1"
INSPECT = "https://searchconsole.googleapis.com/v1/urlInspection/index:inspect"
SIGN_IN = "hermes auth add site-studio:google"


class GscError(Exception):
    """A plain-English problem the owner can act on (never contains a token)."""

    def __init__(self, message: str, status: int = 0):
        super().__init__(message)
        self.status = status


def call(info: dict, method: str, url: str, body: dict | None = None, write: bool = False, timeout: int = 40,
         scope: str | None = None):
    """One Search Console (or Site Verification) API call as the signed-in owner. Returns the parsed JSON (or {}).
    Raises GscError with a plain message. `info`, `write` and `scope` are kept for the callers' shape; the sign-in's
    scopes are declared once in plugin.yaml."""
    try:
        from hermes_cli.plugin_provider_requests import ProviderNotSignedIn, credentialed_provider_request
        from hermes_cli.auth_constants import AuthError
    except ImportError:
        raise GscError("This Hermes is too old for Site Studio's Google features (it needs plugin sign-ins).") from None
    verifying = url.startswith(SV)
    try:
        r = credentialed_provider_request("google", method, url, json=body, timeout=timeout)
    except ProviderNotSignedIn:
        raise GscError(f"Google is not connected yet: run `{SIGN_IN}` once in a terminal.", 401) from None
    except AuthError:
        raise GscError(f"Google did not accept Studio's sign-in. Run `{SIGN_IN}` again.", 401) from None
    except Exception:  # noqa: BLE001  (network errors, rebuilt by Hermes without their request)
        raise GscError("Studio could not reach Google. Check the internet connection and try again.") from None
    if r.status < 300:
        try:
            return r.json() if r.body.strip() else {}
        except ValueError:
            return {}
    try:
        msg = str((r.json().get("error") or {}).get("message") or "")
    except (ValueError, AttributeError):
        msg = ""
    code, low = r.status, msg.lower()
    if code == 401:
        raise GscError(f"Google did not accept Studio's sign-in. Try again; if it keeps happening, run `{SIGN_IN}` again.", 401)
    if verifying and code == 403 and ("has not been used" in low or "is disabled" in low):
        raise GscError("The Site Verification API is switched off in your Google Cloud project. In Google Cloud: APIs & Services → Library → \"Google Site Verification API\" → Enable, wait a minute, then try again.", 403)
    if verifying and code in (400, 403):
        # never Google's own wording; the usual cause is the file not (yet) being on the live site
        raise GscError("Google could not confirm the verification file on the live site. Check that the site was published with the file (open the file's address in a browser: it should show one line starting google-site-verification), then try again.", code)
    if code == 403 and ("has not been used" in low or "is disabled" in low):
        raise GscError("The Search Console API is switched off in your Google Cloud project. In Google Cloud: APIs & Services → Library → \"Google Search Console API\" → Enable.", 403)
    if code == 403:
        raise GscError("Your Google account has no access to this site in Search Console. In Search Console: this site → Settings → Users and permissions → add your account with \"Full\" permission (or verify the site with Studio below).", 403)
    if code == 404:
        raise GscError("Search Console does not know this site (or this page) under that address.", 404)
    if code == 429:
        raise GscError("Google's daily limit for Search Console checks was reached. Try again tomorrow.", 429)
    if code == 400:
        # never Google's own wording: it is not shown anywhere, whatever it contains
        raise GscError("Google could not use that request. If it keeps happening, check that this site's address in Search Console matches the live site.", 400)
    raise GscError(f"Google's Search Console answered with error {code}. Try again in a few minutes.", code)


def site_path(prop: str) -> str:
    return urllib.parse.quote(prop, safe="")


def sites(info: dict) -> list[dict]:
    """Every Search Console property the signed-in account can see: [{siteUrl, permissionLevel}]."""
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
    """The name of the file (googleXXXXXXXXXXXXXXXX.html) that proves the signed-in account owns `site` (a URL-prefix address
    such as https://www.example.com/). Asking for it changes nothing at Google."""
    out = call(info, "POST", f"{SV}/token", {"site": {"type": "SITE", "identifier": site}, "verificationMethod": "FILE"},)
    name = str(out.get("token") or "")
    if not (name.startswith("google") and name.endswith(".html")):
        raise GscError("Google did not give a verification file name. Try again in a few minutes.")
    return name


def verify_owner(info: dict, site: str) -> list[str]:
    """Google checks the account's file on the live site; on success the account is a verified owner of `site`.
    Returns the site's verified owners (emails)."""
    out = call(info, "POST", f"{SV}/webResource?verificationMethod=FILE",
               {"site": {"type": "SITE", "identifier": site}})
    return [str(o) for o in out.get("owners") or []]


def add_site(info: dict, site: str) -> None:
    """Add `site` to the signed-in account's Search Console list (it then shows there with the account as owner)."""
    call(info, "PUT", f"{WM}/sites/{site_path(site)}", write=True)


def inspect(info: dict, prop: str, url: str) -> dict:
    out = call(info, "POST", INSPECT, {"inspectionUrl": url, "siteUrl": prop, "languageCode": "en-US"})
    return (out.get("inspectionResult") or {}).get("indexStatusResult") or {}
