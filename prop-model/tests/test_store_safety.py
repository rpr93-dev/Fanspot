"""Ledger and tracker files under concurrent processes, crashes and damage
(2026-12-21 audit, finding 3). Every API write is its own Python process."""
from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

import pytest

from propmodel import ledger as L, tracker as T
from propmodel.nba import tracker_nba as N

ROOT = Path(__file__).resolve().parents[1]


def _lines(line=1.5):
    return {"lines": [{"player": "A", "stat": "points", "line": line, "over": -110, "under": -110, "book": "DK NJ"}]}


def _cli(tmp_path, ledger, action, i, record, *extra):
    data = tmp_path / f"{action}-{i}.json"
    data.write_text(json.dumps(record))
    return subprocess.Popen([sys.executable, str(ROOT / "prop-model-ledger.py"), action, "--team", "BOS", "--opponent",
                             "NYK", "--event-date", "20270114", "--data", str(data), "--ledger", str(ledger), *extra],
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)


def test_concurrent_processes_lose_no_capture(tmp_path):
    ledger = tmp_path / "ledger.json"
    # enough ballast that read-modify-write cycles overlap without a lock
    L.write_ledger({"version": 1, "games": {f"2026{i:04d}|AAA|BBB": {"pad": "x" * 2000} for i in range(3000)}}, ledger)
    procs = [_cli(tmp_path, ledger, "lines", i, _lines(i + 0.5)) for i in range(8)]
    assert [p.wait(60) for p in procs] == [0] * 8
    got = L.load_game("BOS", "NYK", "20270114", ledger)["lines"]
    assert sorted(s["lines"][0]["line"] for s in got) == [i + 0.5 for i in range(8)]
    assert sorted(p.name for p in tmp_path.iterdir() if "ledger" in p.name) == ["ledger.json"]


def test_two_pre_snapshots_at_once_keep_the_first(tmp_path):
    ledger = tmp_path / "ledger.json"
    rows = lambda *names: {"rows": [{"player": n, "stat": "points", "projection": 1.0} for n in names]}  # noqa: E731
    procs = [_cli(tmp_path, ledger, "pre", i, rows(f"P{i}"), "--once") for i in range(4)]
    out = [json.loads(p.communicate(timeout=60)[0]) for p in procs]
    assert sorted(o["ok"] for o in out) == [False, False, False, True]
    assert {o.get("error") for o in out if not o["ok"]} == {"SNAPSHOT_EXISTS"}
    first = L.load_game("BOS", "NYK", "20270114", ledger)["pre"]["rows"][0]["player"]
    # a strict player superset still repairs a partial snapshot
    p = _cli(tmp_path, ledger, "pre", 9, rows(first, "Late Player"), "--once")
    assert json.loads(p.communicate(timeout=60)[0])["ok"] is True


@pytest.mark.parametrize("content", ["", '{"version": 1, "games": {"2026', "[]", '{"version": 1}'])
def test_a_damaged_ledger_is_an_error_and_is_left_alone(tmp_path, content):
    path = tmp_path / "ledger.json"
    path.write_text(content)
    with pytest.raises(L.StoreCorrupt):
        L.read_ledger(path)
    with pytest.raises(L.StoreCorrupt):
        L.record_lines("BOS", "NYK", "20270114", _lines(), path)
    assert path.read_text() == content


@pytest.mark.parametrize("read,name,content", [
    (T.read_tracker, "tracker.json", b'{"version": 1, "picks": {"a'), (T.read_tracker, "tracker.json", b""),
    (N.read_tracker, "tracker-nba.json.gz", b"\x1f\x8b\x08\x00trunc"), (N.read_tracker, "tracker-nba.json.gz", b""),
    (N.read_tracker, "tracker-nba.json.gz", b"not gzip")])
def test_a_damaged_tracker_is_an_error(tmp_path, read, name, content):
    path = tmp_path / name
    path.write_bytes(content)
    with pytest.raises(L.StoreCorrupt):
        read(path)
    assert read(tmp_path / "absent" / name)["picks"] == {}  # a first run still starts empty


def test_a_lock_file_left_by_a_hard_reset_does_not_block(tmp_path):
    target = tmp_path / "ledger.json"
    Path(str(target) + ".lock").write_text("4242")  # fresh, but no process holds it
    start = time.time()
    with T._FileLock(target, timeout=5):
        assert time.time() - start < 1
    assert not Path(str(target) + ".lock").exists()


def test_the_lock_excludes_other_processes_and_dies_with_its_holder(tmp_path):
    target = tmp_path / "ledger.json"
    code = ("import sys, time; from propmodel.ledger import FileLock\n"
            f"with FileLock({str(target)!r}):\n    print('held', flush=True); time.sleep(60)")
    holder = subprocess.Popen([sys.executable, "-c", code], cwd=ROOT, stdout=subprocess.PIPE, text=True)
    try:
        assert holder.stdout.readline().strip() == "held"
        # an old lock is still a lock while its holder lives
        os.utime(str(target) + ".lock", (time.time() - 3600,) * 2)
        with pytest.raises(TimeoutError):
            L.FileLock(target, timeout=0.3).__enter__()
        holder.send_signal(signal.SIGKILL)
        holder.wait(10)
        with L.FileLock(target, timeout=5):
            pass
    finally:
        holder.kill()


def test_writes_reach_the_disk_before_the_rename(tmp_path, monkeypatch):
    calls = []
    real_sync, real_replace = os.fsync, os.replace
    monkeypatch.setattr(os, "fsync", lambda fd: (calls.append("fsync"), real_sync(fd)))
    monkeypatch.setattr(os, "replace", lambda a, b: (calls.append("replace"), real_replace(a, b)))
    for write, data, name in ((L.write_ledger, {"games": {}}, "l.json"), (T.write_tracker, {"picks": {}}, "t.json"),
                              (N.write_tracker, {"picks": {}}, "n.json.gz")):
        calls.clear()
        write(data, tmp_path / name)
        assert calls[:2] == ["fsync", "replace"]
