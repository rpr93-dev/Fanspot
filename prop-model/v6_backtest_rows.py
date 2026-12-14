#!/usr/bin/env python
"""Score V6 (frozen artifacts) on historical line rows — for Muse.

Input CSV columns: player_id (GSIS) | stat | kickoff_utc | capture_utc | team | opponent |
line | over_odds | under_odds   (one row per player-market-game; capture_utc < kickoff_utc).
Each row is projected AS OF its capture_utc: rolling features use only strictly
earlier games; depth/injury snapshots are admitted only if available by
capture_utc. Output CSV adds: v6_mean, v6_p50, q05..q95, p_model_over, p_push,
p_market_over (power), side, ev, edge_mean, edge_median, refused_reason.

    python v6_backtest_rows.py --input muse_rows.csv --output v6_scored.csv
"""
from __future__ import annotations

import argparse
import pickle
import sys
from pathlib import Path

import pandas as pd

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from propmodel.v6 import sources as S  # noqa: E402
from propmodel.v6.config import V6Config  # noqa: E402
from propmodel.v6.features import LeakageError, assert_pregame, build_table, matrix, schedule_frame  # noqa: E402
from propmodel.v6.models import add_baselines, line_probabilities  # noqa: E402
from propmodel.v6.selection import select  # noqa: E402


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--input", required=True)
    ap.add_argument("--output", required=True)
    a = ap.parse_args(argv)
    cfg = V6Config()
    rows = pd.read_csv(a.input)
    rows["kickoff_utc"] = pd.to_datetime(rows["kickoff_utc"], utc=True)
    rows["capture_utc"] = pd.to_datetime(rows["capture_utc"], utc=True)
    if (rows["capture_utc"] >= rows["kickoff_utc"]).any():
        raise SystemExit("rows with capture_utc >= kickoff_utc — refusing (post-kickoff information)")
    frames = S.load_all(S.DEFAULT_SEASONS, HERE / "cache", extras=cfg.extra_sources())
    sch = schedule_frame(frames["schedules"])
    long = pd.concat([sch.assign(team=sch["home_team"]), sch.assign(team=sch["away_team"])])[["game_id", "team", "kickoff_utc", "season", "week"]]
    rows = rows.merge(long, on=["team", "kickoff_utc"], how="left", suffixes=("", "_s"))
    tg = rows.dropna(subset=["game_id"]).rename(columns={"capture_utc": "as_of_utc"})
    tg = tg.sort_values("as_of_utc").drop_duplicates(["player_id", "game_id"], keep="first")
    table = build_table(frames, cfg, targets=tg[["player_id", "game_id", "team", "season", "week", "as_of_utc"]])
    models = {s: pickle.load(open(HERE / "cache" / "v6" / "models" / f"{s}.pkl", "rb"))
              for s in cfg.stats if (HERE / "cache" / "v6" / "models" / f"{s}.pkl").exists()}
    out = []
    qs = list(cfg.quantiles)
    for stat, grp in rows.groupby("stat"):
        if stat not in models:
            out.append(grp.assign(refused_reason="NO_FROZEN_MODEL"))
            continue
        m = add_baselines(matrix(table, stat, cfg), stat).set_index(["player_id", "game_id"])
        for _, r in grp.iterrows():
            rec = r.to_dict()
            key = (r["player_id"], r.get("game_id"))
            if pd.isna(r.get("game_id")) or key not in m.index:
                rec["refused_reason"] = "GAME_OR_PLAYER_NOT_FOUND"
                out.append(pd.DataFrame([rec])); continue
            f = m.loc[[key]].iloc[[0]].reset_index()
            if float(f["games_in_window"].fillna(0).iloc[0]) < cfg.min_history_games:
                rec["refused_reason"] = "INSUFFICIENT_HISTORY"
                out.append(pd.DataFrame([rec])); continue
            try:
                assert_pregame(f.iloc[0], cfg.features)
            except LeakageError as e:
                rec["refused_reason"] = f"LEAKAGE: {e}"
                out.append(pd.DataFrame([rec])); continue
            pr = models[stat].predict(f)
            q = pr["quantiles"][0]
            rec.update({"v6_mean": float(pr["mean"][0]), "v6_p50": float(q[qs.index(0.5)]),
                        **{f"q{int(t * 100):02d}": float(v) for t, v in zip(qs, q)}})
            if pd.notna(r.get("line")):
                pl = line_probabilities(q, qs, float(r["line"]))
                sel = select(pl["over"], pl["push"], float(r["line"]), r.get("over_odds"), r.get("under_odds"),
                             rec["v6_mean"], rec["v6_p50"], tie_side=cfg.ev_tie_side, devig_method=cfg.devig_method)
                rec.update({"p_model_over": pl["over"], "p_push": pl["push"], "p_market_over": sel["p_market_over"],
                            "side": sel["side"], "ev": sel["ev"], "edge_mean": sel["edge_mean"],
                            "edge_median": sel["edge_median"]})
            out.append(pd.DataFrame([rec]))
    res = pd.concat(out, ignore_index=True)
    res["model_version"], res["config_hash"], res["feature_hash"] = "v6", cfg.config_hash(), cfg.feature_hash()
    res.to_csv(a.output, index=False)
    print(f"wrote {len(res)} rows ({res['refused_reason'].notna().sum() if 'refused_reason' in res else 0} refused) to {a.output}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
