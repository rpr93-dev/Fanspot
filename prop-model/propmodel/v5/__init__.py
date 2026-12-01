"""NFL prop model V5 (modular; see V5-MUSE-BACKTEST.md).

Components (each independently comparable):
  data/cutoff ..... propmodel.schedule + data_pipeline (leakage-safe dates)
  independent ..... v5.independent (V4 engine + adaptive efficiency + passing diagnostics)
  market .......... v5.market (de-vig methods, blends, line benchmark)
  uncertainty ..... v4.distributions (unchanged)
  calibration ..... v5.calibration (fit / walk-forward / metrics)
  residual ........ v5.residual (market-relative models)
  selection ....... v5.selection (integrity vs statistical gates, headlines)
  tracking ........ propmodel.tracker
"""

from .config import MODEL_VERSION, V5Config, load_config  # noqa: F401
