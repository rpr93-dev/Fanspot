"""Cron jobs must tell "DraftKings has not posted this game yet" from an outage,
and log the exit code the job really had (audit finding 8)."""
from __future__ import annotations

import datetime as dt
import io
import shutil
import subprocess
import urllib.error
from pathlib import Path

import pytest

import daily_warm as DW
import line_refresh as LR

ROOT = Path(__file__).resolve().parents[1]
NOW = dt.datetime.now(dt.timezone.utc)
TIP = (NOW + dt.timedelta(hours=5)).strftime("%Y-%m-%dT%H:%MZ")


def _http_error(status, body):
    return urllib.error.HTTPError("http://x/api/dk-props", status, "x", {}, io.BytesIO(body.encode()))


NOT_POSTED = (404, '{"error": "DK_LINES_NOT_POSTED"}')
OUTAGES = [(502, '{"error": "DK_LINES_UNAVAILABLE"}'), (404, "<html>page not found</html>"), (404, '["x"]')]


@pytest.fixture
def one_game(monkeypatch):
    event = {"id": "1", "date": TIP, "status": {"type": {"name": "STATUS_SCHEDULED"}}, "competitions": [{"competitors": [
        {"homeAway": "away", "team": {"abbreviation": "BOS"}}, {"homeAway": "home", "team": {"abbreviation": "NYK"}}]}]}
    for mod in (LR, DW):
        monkeypatch.setattr(mod, "get", lambda base, path, timeout=None: {"events": [], "projections": []})
        monkeypatch.setattr(mod, "get_json", lambda url, timeout=None: {"events": [event] if "nba" in url else []})
    monkeypatch.setattr("sys.argv", ["job", "--base", "http://x"])

    def answer(status, body):
        def post(base, path, payload, timeout=None):
            raise _http_error(status, body)
        for mod in (LR, DW):
            monkeypatch.setattr(mod, "post", post)
    return answer


@pytest.mark.parametrize("job", [lambda: LR.main(["--base", "http://x"]), lambda: DW.main()], ids=["refresh", "warm"])
def test_not_posted_is_not_a_failure_but_an_outage_is(one_game, capsys, job):
    one_game(*NOT_POSTED)
    assert job() == 0
    out = capsys.readouterr().out
    assert "BOS@NYK" in out and "not posted yet" in out and "1 not posted" in out and "0 failed" in out
    for outage in OUTAGES:
        one_game(*outage)
        assert job() == 2
        assert "1 failed" in capsys.readouterr().out


@pytest.mark.parametrize("script,log", [("line-refresh.sh", "line-refresh.log"), ("daily-warm.sh", "daily-warm.log"),
                                        ("late-capture.sh", "late-capture.log")])
def test_shell_wrappers_report_the_real_exit_code(tmp_path, script, log):
    here = tmp_path / "prop-model"
    (here / ".venv" / "bin").mkdir(parents=True)
    shutil.copy(ROOT / script, here / script)
    python = here / ".venv" / "bin" / "python"
    python.write_text("#!/bin/sh\ncase \"$*\" in *line_refresh.py*|*daily_warm.py*) exit 7;; esac\n")
    python.chmod(0o755)
    r = subprocess.run(["bash", str(here / script)])
    assert r.returncode == 7
    assert "exit 7" in (here / log).read_text()
