"""DK disk cache: display only, least privilege, never a banked price.

* a hit is marked ``cached`` and keeps the ORIGINAL fetch time (``scrape_time``)
* ``--refresh`` (banked captures) never reads the cache, always fetches live,
  then refreshes the file; ``--no-cache`` (NFL) neither reads nor writes
* files 0640 / dir 0750, written atomically
"""
from __future__ import annotations

import json
import os
import stat
import time

import pytest

from propmodel import dk_props as D


@pytest.fixture
def fake_fetch(monkeypatch):
    calls = []

    def fetch(sport, team, opponent, day, game_time=None):
        calls.append((sport, team, opponent, day))
        ts = f"2026-12-14T23:{len(calls):02d}:00+00:00"
        return {"results": {"DK NJ": {"props": [{"player": "A", "line": 20.5 + len(calls), "timestamp": ts}],
                                      "timestamp": ts, "source": "dk-direct"}},
                "total_props": 1, "scrape_time": ts}

    monkeypatch.setattr(D, "fetch_dk_lines", fetch)
    return calls


def test_hit_is_marked_cached_and_keeps_the_original_fetch_time(tmp_path, fake_fetch):
    first = D.fetch_dk_lines_cached("NBA", "BOS", "NYK", "20261214", cache_root=str(tmp_path))
    assert "cached" not in first and len(fake_fetch) == 1
    again = D.fetch_dk_lines_cached("NBA", "BOS", "NYK", "20261214", cache_root=str(tmp_path))
    assert again["cached"] is True and len(fake_fetch) == 1
    assert again["scrape_time"] == first["scrape_time"]  # never re-stamped as "now"
    # the marker is never persisted
    f = tmp_path / "dk" / "NBA_BOS_NYK_20261214.json"
    assert "cached" not in json.loads(f.read_text())


def test_refresh_always_fetches_live_and_refreshes_the_file(tmp_path, fake_fetch):
    D.fetch_dk_lines_cached("NBA", "BOS", "NYK", "20261214", cache_root=str(tmp_path))
    fresh = D.fetch_dk_lines_cached("NBA", "BOS", "NYK", "20261214", cache_root=str(tmp_path), refresh=True)
    assert len(fake_fetch) == 2 and "cached" not in fresh
    assert fresh["scrape_time"].endswith("23:02:00+00:00")
    hit = D.fetch_dk_lines_cached("NBA", "BOS", "NYK", "20261214", cache_root=str(tmp_path))
    assert hit["cached"] and hit["scrape_time"] == fresh["scrape_time"]


def test_cli_refresh_and_no_cache(tmp_path, fake_fetch, capsys):
    args = ["--sport", "NBA", "--team", "BOS", "--opponent", "NYK", "--game-date", "20261214",
            "--cache-root", str(tmp_path)]
    assert D.main(args) == 0
    assert D.main(args + ["--refresh"]) == 0
    assert len(fake_fetch) == 2
    assert D.main(args) == 0 and len(fake_fetch) == 2       # served from the refreshed file
    out = [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.startswith("{")]
    assert [o.get("cached", False) for o in out] == [False, False, True]
    # --no-cache (NFL): live, and nothing read or written
    nfl = ["--sport", "NFL", "--team", "BUF", "--opponent", "MIA", "--game-date", "20261214",
           "--cache-root", str(tmp_path), "--no-cache"]
    assert D.main(nfl) == 0 and D.main(nfl) == 0 and len(fake_fetch) == 4
    assert not (tmp_path / "dk" / "NFL_BUF_MIA_20261214.json").exists()


def test_cache_files_and_dir_least_privilege(tmp_path, fake_fetch):
    old = os.umask(0o002)  # even a permissive umask must not widen them
    try:
        D.fetch_dk_lines_cached("NBA", "BOS", "NYK", "20261214", cache_root=str(tmp_path))
    finally:
        os.umask(old)
    d = tmp_path / "dk"
    f = d / "NBA_BOS_NYK_20261214.json"
    assert stat.S_IMODE(d.stat().st_mode) == 0o750
    assert stat.S_IMODE(f.stat().st_mode) == 0o640
    assert not [p for p in d.iterdir() if p.name.startswith(".dk-")]  # no temp leftovers


def test_unwritable_cache_degrades_to_live(tmp_path, fake_fetch):
    d = tmp_path / "dk"
    d.mkdir()
    d.chmod(0o500)
    try:
        if os.access(d, os.W_OK):
            pytest.skip("running as a user that ignores directory modes")
        out = D.fetch_dk_lines_cached("NBA", "BOS", "NYK", "20261214", cache_root=str(tmp_path))
        assert out["results"] and "cached" not in out
    finally:
        d.chmod(0o750)


def test_expired_entry_is_not_served(tmp_path, fake_fetch):
    D.fetch_dk_lines_cached("NBA", "BOS", "NYK", "20261214", cache_root=str(tmp_path))
    f = tmp_path / "dk" / "NBA_BOS_NYK_20261214.json"
    old = time.time() - 31 * 60
    os.utime(f, (old, old))
    out = D.fetch_dk_lines_cached("NBA", "BOS", "NYK", "20261214", cache_root=str(tmp_path))
    assert "cached" not in out and len(fake_fetch) == 2
