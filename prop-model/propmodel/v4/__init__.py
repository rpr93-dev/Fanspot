"""NFL prop model V4 (see V4-MUSE-BACKTEST.md at the repo root).

V3 (``propmodel.model.project``) is preserved unchanged; V4 is selected with
``propmodel.cli --model-version v4`` (or ``both``).
"""

from .config import MODEL_VERSION, V4Config, load_config  # noqa: F401
