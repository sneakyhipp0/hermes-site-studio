"""Keys stay with Hermes and go only to the server they belong to. Needs Hermes' Python (pytest, fastapi)."""
import ast, http.server, importlib.util, json, os, re, subprocess, sys, threading
from pathlib import Path
import pytest

SRC = Path(__file__).parents[1] / "dashboard" / "plugin_api.py"
PLANTED = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CODEX_API_KEY", "OPENROUTER_API_KEY", "GITHUB_TOKEN", "GH_TOKEN",
           "VERCEL_TOKEN", "TELEGRAM_BOT_TOKEN", "SITE_STUDIO_META_TOKEN", "SITE_STUDIO_PLACES_KEY", "SOME_FUTURE_KEY"]


@pytest.fixture(scope="module")
def api(tmp_path_factory):
    home = tmp_path_factory.mktemp("home")
    dash = home / "plugins" / "site-studio" / "dashboard"
    dash.mkdir(parents=True)
    (dash / "plugin_api.py").write_bytes(SRC.read_bytes())
    os.environ["SITE_STUDIO_STARTER"] = str(home / "starter")
    spec = importlib.util.spec_from_file_location("ss_api", dash / "plugin_api.py")
    m = importlib.util.module_from_spec(spec)
    sys.modules["ss_api"] = m
    spec.loader.exec_module(m)
    return m


@pytest.fixture
def planted(monkeypatch):
    for k in PLANTED:
        monkeypatch.setenv(k, "planted-" + k)


def child(env):
    out = subprocess.run([sys.executable, "-c", "import os,json;print(json.dumps(dict(os.environ)))"], env=env, capture_output=True, text=True)
    return {k for k, v in json.loads(out.stdout).items() if v.startswith("planted-")}


def test_child_programs_get_no_keys(api, planted):
    assert child(api._clean_env()) == child(api._git_env()) == child(api._agent_env("claude")) == child(api._agent_env("codex")) == set()


def test_agent_keys_only_when_switched_on_and_only_its_own(api, planted, monkeypatch):
    monkeypatch.setattr(api, "ss_setting", lambda k, d: True if k == "agent_api_keys" else d)
    assert child(api._agent_env("claude")) == {"ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"}
    assert child(api._agent_env("codex")) == {"OPENAI_API_KEY", "CODEX_API_KEY"}
    assert child(api._clean_env()) == child(api._git_env()) == set()


def test_every_program_is_given_its_environment():
    tree = ast.parse(SRC.read_text(encoding="utf-8"))
    for n in ast.walk(tree):
        if isinstance(n, ast.Call) and ast.unparse(n.func) in ("subprocess.run", "subprocess.Popen", "subprocess.check_output"):
            assert any(k.arg == "env" for k in n.keywords), f"line {n.lineno} passes on Hermes' whole environment"
    assert len(re.findall(r"os\.environ\b(?!\.get)", SRC.read_text(encoding="utf-8"))) == 1       # _env_only


@pytest.fixture
def servers():
    seen = []

    def make(redirect_to=None):
        class H(http.server.BaseHTTPRequestHandler):
            def answer(self):
                self.rfile.read(int(self.headers.get("Content-Length") or 0))
                if redirect_to:
                    self.send_response(302); self.send_header("Location", redirect_to + self.path); self.send_header("Content-Length", "0"); self.end_headers()
                else:
                    seen.append(self.path); self.send_response(200); self.send_header("Content-Length", "2"); self.end_headers(); self.wfile.write(b"{}")
            do_GET = do_POST = answer
            def log_message(self, *a): pass
        s = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=s.serve_forever, daemon=True).start()
        return s, f"http://127.0.0.1:{s.server_port}"
    other, other_url = make()
    first, first_url = make(other_url)
    yield first_url, other_url, seen
    first.shutdown(); other.shutdown()


def test_keys_never_follow_a_redirect(api, servers, monkeypatch):
    first, other, seen = servers
    monkeypatch.setattr(api, "_secret", lambda name: "secret-key")
    monkeypatch.setattr(api, "_places_spend", lambda: None)
    for name in ("_CF_API", "_RESEND_API", "_PSI_API", "_META", "_PLACES_API"):
        monkeypatch.setattr(api, name, first)
    calls = [lambda: api._cf_api("/zones"), lambda: api._email_resend_read("k", "example.com"), lambda: api._psi_read("https://example.com", "k"),
             lambda: api._meta_call("GET", "me"), lambda: api._meta_call("POST", "me/feed", {"message": "x"}), lambda: api._meta_get("me", {"client_secret": "s"}),
             lambda: api._places_call("POST", "/places:searchText", "id", {"textQuery": "x"})]
    for c in calls:
        try:
            c()
        except (api.HTTPException, api._MetaError):
            pass
    assert seen == []
    api.urllib.request.urlopen(first + "/control").read()
    assert seen == ["/control"]                     # the stand-in servers really do redirect


def test_meta_keys_come_only_from_hermes_scope(api, monkeypatch):
    assert "load_env" not in SRC.read_text(encoding="utf-8")
    monkeypatch.setattr(api, "_secret", lambda n: "v-" + n)
    assert api._meta_secret("X") == "v-X"
    got = []
    ctx = api.contextvars.ContextVar("scope"); ctx.set("keys")
    t = api._thread(lambda: got.append(ctx.get(None))); t.start(); t.join()
    assert got == ["keys"]                           # what the Meta login's thread relies on


@pytest.mark.parametrize("routed", [True, False])
def test_saving_a_key_shares_nothing_else(api, monkeypatch, tmp_path, routed):
    """A save writes the profile's .env and is readable at once, but no other line of that .env may reach the
    environment all profiles share; for a routed profile the saved key may not either."""
    from agent.secret_scope import reset_secret_scope, set_secret_scope
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override
    launch = tmp_path / "launch"; launch.mkdir()
    monkeypatch.setenv("HERMES_HOME", str(launch if routed else api.HOME))
    env = api.HOME / ".env"
    env.write_text("SS_TEST_OTHER_KEY=other\n", encoding="utf-8")
    name = "SITE_STUDIO_META_APP_ID"
    for k in (name, "SS_TEST_OTHER_KEY"):
        monkeypatch.setenv(k, "x"); monkeypatch.delenv(k)          # so both are put back afterwards
    home = set_hermes_home_override(str(api.HOME))
    scope = set_secret_scope({"SS_TEST_OTHER_KEY": "other"}, profile_home=str(api.HOME))
    try:
        api._save_secret(name, "12345")
        assert api._meta_secret(name) == "12345"
        api._save_secret(name, "67890")                            # and a changed key replaces the old one
        assert api._meta_secret(name) == "67890"
    finally:
        reset_secret_scope(scope); reset_hermes_home_override(home)
    assert "67890" in env.read_text(encoding="utf-8") and "SS_TEST_OTHER_KEY=other" in env.read_text(encoding="utf-8")
    assert "SS_TEST_OTHER_KEY" not in os.environ
    assert not routed or name not in os.environ
    assert not (launch / ".env").exists()


def test_starter_is_the_checked_commit(api):
    api._starter_download(api.STARTER_REPO)
    head = subprocess.run(["git", "rev-parse", "HEAD"], cwd=api.STARTER, capture_output=True, text=True).stdout.strip()
    assert head == api.STARTER_COMMIT and (api.STARTER / "scripts" / "new-site.mjs").exists()
    assert api._sb_git("status", "--porcelain") == "" and api._sb_git("rev-parse", "--abbrev-ref", "HEAD").strip() == "main"
    assert [x.name for x in api.STARTER.parent.iterdir() if x.name.startswith("starter-")] == []
