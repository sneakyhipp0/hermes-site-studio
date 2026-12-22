"""Site Studio's hourly up-check (run by Hermes' scheduler as a script-only job, "[site-studio] Hourly up-check").

    site_uptime.py                  check every published site's home and contact page; print a message only
                                    when a site went down (2 failed checks in a row) or came back up
    site_uptime.py --only a,b       testing: just these Studio projects
    site_uptime.py --status         print the saved state, one line per page (never sends anything)

The job runs with no AI: Hermes delivers whatever this prints, and an empty output sends nothing. The checks
themselves are Site Studio's (tools/uptime.mjs: one light GET per page, server sites never contacted).
"""
from __future__ import annotations

import importlib.util
import json
import os
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve()
# Shipped in the plugin's tools folder; Hermes' scheduler runs a copy from $HERMES_HOME/scripts. Either way, find both.
if (HERE.parents[1] / "dashboard" / "plugin_api.py").is_file():          # <home>/plugins/site-studio/tools/
    PLUGIN, HOME = HERE.parents[1], HERE.parents[3]
else:                                                                    # <home>/scripts/
    HOME = HERE.parents[1]
    PLUGIN = HOME / "plugins" / "site-studio"
os.environ.setdefault("HERMES_HOME", str(HOME))
for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass


def _studio():
    spec = importlib.util.spec_from_file_location("site_studio_api", PLUGIN / "dashboard" / "plugin_api.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def run(only: list[str] | None = None) -> int:
    rep = _studio().health_uptime(only)
    if rep["alerts"]:
        print("\n\n".join(rep["alerts"]))
    return 0


def status() -> int:
    studio = _studio()
    state = studio._read_json(studio._UPTIME_FILE, {})
    for pid, st in state.items():
        for url, s in (st.get("pages") or {}).items():
            last = s.get("last") or {}
            when = time.strftime("%Y-%m-%d %H:%M", time.localtime(last.get("at") or 0))
            print(f"{pid:18} {'UP  ' if last.get('ok') else 'DOWN'} {when}  {url}  fails={s.get('fails', 0)}{' ALERTED' if s.get('alerted') else ''}")
        print(f"{pid:18} outages kept: {len(st.get('outages') or [])}")
    return 0


if __name__ == "__main__":
    a = sys.argv[1:]
    if not a:
        sys.exit(run())
    if a[:1] == ["--only"] and len(a) == 2:
        sys.exit(run([x for x in a[1].split(",") if x]))
    if a == ["--status"]:
        sys.exit(status())
    print(__doc__)
    sys.exit(2)
