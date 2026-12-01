#!/usr/bin/env python
"""Fit / evaluate sportsbook-relative probability calibration (V5 Phase 2).

Training rows come from settled picks — either the tracker store or a CSV
from Muse's backtest — and must be OUTCOMES AVAILABLE BEFORE the period you
apply the map to.

    # Walk-forward evaluation of every method (out-of-sample only):
    python calibrate.py evaluate --csv muse_picks.csv --out eval_out/calibration_report.json
    python calibrate.py evaluate --tracker tracker/tracker.json --version v4

    # Fit one deployable map on rows with kickoff <= --train-through:
    python calibrate.py fit --csv muse_picks.csv --method hierarchical --train-through 2026-11-10 \
        --out cache/calibration/v5_hierarchical_20261110.json

CSV columns: kickoff (ISO), stat, p (raw model P(win|no push) of the picked
side), won (1/0; pushes omitted or won blank), p_market (optional no-vig
probability of the picked side), week (optional grouping key).
"""

from __future__ import annotations

import argparse
import csv
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from propmodel.v5 import calibration as C  # noqa: E402
from propmodel.v5.market import devig  # noqa: E402


def rows_from_csv(path: str) -> list[dict]:
    out = []
    with open(path, newline="", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            if r.get("won") in ("", None):
                continue  # push / unsettled
            out.append({"kickoff": r["kickoff"], "stat": r.get("stat"), "p": float(r["p"]),
                        "won": int(float(r["won"])), "week": r.get("week") or r["kickoff"][:10],
                        "p_market": float(r["p_market"]) if r.get("p_market") not in (None, "") else None})
    return out


def rows_from_tracker(path: str, version: str, include_unverified: bool = False) -> list[dict]:
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    out = []
    for p in data.get("picks", {}).values():
        if p.get("modelVersion") != version or p.get("excluded") or p.get("status") not in ("won", "lost"):
            continue
        if not include_unverified and p.get("integrity") != "verified":
            continue
        c = p.get("confidence") or {}
        raw = c.get("pWinRaw", c.get("pWin"))
        if raw is None and c.get("pickPct") is not None:
            raw = float(c["pickPct"]) / 100.0
        if raw is None:
            continue
        mk = devig(p.get("overOdds"), p.get("underOdds"))
        pm = None if mk is None else (mk[0] if p.get("side") == "over" else mk[1])
        out.append({"kickoff": p["kickoff"], "stat": p["stat"], "p": float(raw), "won": int(p["status"] == "won"),
                    "week": p.get("weekStart") or p["kickoff"][:10], "p_market": pm})
    return out


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("command", choices=["fit", "evaluate"])
    src = ap.add_mutually_exclusive_group(required=True)
    src.add_argument("--csv")
    src.add_argument("--tracker")
    ap.add_argument("--version", default="v5", help="tracker model version (v3|v4|v5)")
    ap.add_argument("--include-unverified", action="store_true", help="include pre-cutoff-fix tracker picks (NOT recommended)")
    ap.add_argument("--method", choices=C.METHODS, default="hierarchical")
    ap.add_argument("--train-through", help="fit: only rows with kickoff <= this ISO date/time")
    ap.add_argument("--min-train", type=int, default=C.MIN_TRAIN)
    ap.add_argument("--out")
    a = ap.parse_args(argv)
    rows = rows_from_csv(a.csv) if a.csv else rows_from_tracker(a.tracker, a.version, a.include_unverified)

    if a.command == "fit":
        if not a.train_through:
            print("fit requires --train-through (the latest kickoff whose outcome may be used)", file=sys.stderr)
            return 2
        train = [r for r in rows if r["kickoff"] <= a.train_through + ("" if "T" in a.train_through else "T23:59:59")]
        model = C.fit(train, a.method)
        model["source"] = a.csv or a.tracker
        if a.out:
            C.save(model, a.out)
        print(json.dumps({k: v for k, v in model.items() if k != "params"} | {"params_keys": list((model.get("params") or {}).keys())}))
        return 0

    report = {"n_rows": len(rows), "raw": C.metrics([r["p"] for r in rows], [r["won"] for r in rows])}
    for m in C.METHODS:
        if m == "market" and not any(r.get("p_market") is not None for r in rows):
            report[m] = {"skipped": "no p_market column"}
            continue
        wf = C.walk_forward(rows, m, week_key=lambda r: r["week"], min_train=a.min_train)
        oos = [r for r in wf if r["calibrated"]]
        report[m] = {
            "n_out_of_sample": len(oos),
            "raw_on_same_rows": C.metrics([r["p"] for r in oos], [r["won"] for r in oos]),
            "calibrated": C.metrics([r["p_cal"] for r in oos], [r["won"] for r in oos]),
        }
    if any(r.get("p_market") is not None for r in rows):
        mk = [r for r in rows if r.get("p_market") is not None]
        report["market_no_vig_benchmark"] = C.metrics([r["p_market"] for r in mk], [r["won"] for r in mk])
    if a.out:
        Path(a.out).parent.mkdir(parents=True, exist_ok=True)
        Path(a.out).write_text(json.dumps(report, indent=1))
    print(json.dumps({k: (v.get("calibrated", v) if isinstance(v, dict) else v) for k, v in report.items()}, default=str)[:4000])
    return 0


if __name__ == "__main__":
    sys.exit(main())
