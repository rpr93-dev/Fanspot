"""sources._cached: finished seasons never refetch; the current season refreshes
after its TTL; a failed refresh keeps the cached copy (2026-12-14 stale-cache fix)."""
import os
import time
from datetime import date

import pandas as pd
import pytest

from propmodel.v6 import sources as S


def _write(path, n):
    path.parent.mkdir(parents=True, exist_ok=True)
    pd.DataFrame({"x": range(n)}).to_parquet(path, index=False)


def _age(path, seconds):
    t = time.time() - seconds
    os.utime(path, (t, t))


def test_current_season_rollover():
    assert S.current_season(date(2026, 12, 14)) == 2026
    assert S.current_season(date(2027, 1, 20)) == 2026
    assert S.current_season(date(2027, 3, 1)) == 2027


def test_fresh_file_is_not_refetched(tmp_path):
    p = tmp_path / "a.parquet"
    _write(p, 3)
    calls = []
    df = S._cached(p, lambda: calls.append(1) or pd.DataFrame({"x": [9]}), max_age_s=3600)
    assert len(df) == 3 and not calls


def test_no_ttl_never_refetches_even_when_old(tmp_path):
    p = tmp_path / "a.parquet"
    _write(p, 3)
    _age(p, 10 * 365 * 86400)
    df = S._cached(p, lambda: pytest.fail("finished season must not refetch"))
    assert len(df) == 3


def test_stale_file_is_refetched_atomically(tmp_path):
    p = tmp_path / "a.parquet"
    _write(p, 3)
    _age(p, 2 * 86400)
    df = S._cached(p, lambda: pd.DataFrame({"x": range(5)}), max_age_s=3600)
    assert len(df) == 5 and len(pd.read_parquet(p)) == 5
    assert not [f for f in tmp_path.iterdir() if f.name.endswith(".tmp")]


def test_failed_refresh_keeps_cached_copy(tmp_path):
    p = tmp_path / "a.parquet"
    _write(p, 3)
    _age(p, 2 * 86400)

    def boom():
        raise RuntimeError("network down")

    df = S._cached(p, boom, max_age_s=3600)
    assert len(df) == 3


def test_per_season_refreshes_only_the_live_season(tmp_path, monkeypatch):
    monkeypatch.setattr(S, "current_season", lambda today=None: 2026)
    root = S.cache_root(tmp_path) / "player_stats"
    for s in (2025, 2026):
        _write(root / f"{s}.parquet", 2)
        _age(root / f"{s}.parquet", 2 * 86400)
    fetched = []

    def fetch_one(s):
        fetched.append(s)
        return pd.DataFrame({"x": range(4)})

    out = S._per_season("player_stats", [2025, 2026], tmp_path, fetch_one)
    assert fetched == [2026]
    assert len(out) == 2 + 4
