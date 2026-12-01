"""V5 preservation (handoff §9 item 22): a fixed V5 input must produce output
byte-identical to the V5 code as committed before V6 (6fed940; the golden file
was generated from a clean worktree of that commit)."""

from pathlib import Path

from propmodel import cli

G = Path(__file__).parent / "golden"


def test_v5_output_byte_identical_to_pre_v6_commit(tmp_path):
    out = tmp_path / "v5.json"
    rc = cli.main(["--input", str(G / "v5_batch.json"), "--weekly", str(G / "v5_weekly.csv"), "--as-of", "2026-10-18",
                   "--no-cache", "--no-schedule-fetch", "--cache-dir", str(tmp_path / "c"), "--model-version", "v5",
                   "--output", str(out)])
    assert rc == 0
    assert out.read_bytes() == (G / "v5_output_HEAD.json").read_bytes()
