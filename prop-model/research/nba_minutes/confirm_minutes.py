#!/usr/bin/env python
"""One-time current-season minutes confirmation: frozen nba-v3 minutes
(minutes.V3_COEF) vs nba-v2 on played rows of the confirm dataset.

    .venv/bin/python research/nba_minutes/confirm_minutes.py --ds cache/nba/minutes_ds_confirm.pkl
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(HERE))

from fit import boot_diff, design, metrics  # noqa: E402
from propmodel.nba.minutes import V3_COEF, predict_minutes  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ds", required=True)
    ap.add_argument("--skip-dates", type=int, default=25)
    a = ap.parse_args()
    ds = pd.read_pickle(a.ds)
    dates = sorted(ds["date"].unique())[a.skip_dates:]
    ds = ds[ds["date"].isin(dates) & ds["played"]].reset_index(drop=True)
    recs = ds.to_dict("records")
    v3 = []
    for r in recs:
        f = dict(r)
        for k in ("vac", "ret", "vac_same", "ret_same", "vac_start"):
            f[k] = r.get("rep_" + k)
        v3.append(predict_minutes(f, V3_COEF))
    v3 = np.array(v3)
    act = ds["minutes"].to_numpy(float)
    v2 = ds["min_nbav2"].to_numpy(float)
    v1 = ds["min_nbav1"].to_numpy(float)
    d, lo, hi = boot_diff(v3, v2, act, ds["date"].to_numpy())
    X = design(ds)
    vac10 = (X["vac"] >= 10).to_numpy()
    out = {"rows": int(len(ds)), "dates": len(dates), "from": str(pd.Timestamp(dates[0]).date()),
           "to": str(pd.Timestamp(dates[-1]).date()), "with_report": float(ds["has_report"].mean()),
           "nba-v1": metrics(v1, act), "nba-v2": metrics(v2, act), "nba-v3": metrics(v3, act),
           "v3_minus_v2_mae": [round(d, 3), round(lo, 3), round(hi, 3)],
           "vac>=10": {"n": int(vac10.sum()), "v2": metrics(v2, act, vac10)["mae"], "v3": metrics(v3, act, vac10)["mae"]}}
    print(json.dumps(out, indent=1))


if __name__ == "__main__":
    main()
