"""Two writers of one cache file must not steal each other's temp file."""
import json
from concurrent.futures import ThreadPoolExecutor

from propmodel.nba.fetcher import _write_json
from propmodel.reliability import DiskCache


def _hammer(write):
    with ThreadPoolExecutor(8) as pool:
        for f in [pool.submit(write, i) for i in range(400)]:
            f.result()


def test_nba_event_cache(tmp_path):
    path = tmp_path / "401.json"
    _hammer(lambda i: _write_json(path, {"i": i, "pad": "x" * 5000}))
    assert "i" in json.loads(path.read_text())
    assert [p.name for p in tmp_path.iterdir()] == ["401.json"]


def test_disk_cache(tmp_path):
    cache = DiskCache(tmp_path)
    _hammer(lambda i: cache.set("k", {"i": i, "pad": "x" * 5000}))
    assert "i" in cache.get("k")
