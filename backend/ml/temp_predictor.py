"""
==============================================================================
FILE: backend/ml/temp_predictor.py
PURPOSE:
Multi-horizon ML temperature predictor (+15m, +30m, +60m) trained on
resampled 5-minute real PostgreSQL/SQLite telemetry_logs blended with
cold_box_project simulated fault scenarios.
==============================================================================
"""

from __future__ import annotations

import os
import time
import logging
from typing import Any, Dict, List, Optional, Tuple

logger = logging.getLogger("coldchain.ml")

ML_DIR = os.path.dirname(os.path.abspath(__file__))
MODEL_PATH = os.path.join(ML_DIR, "temp_predictor.joblib")
SIM_CSV_PATH = os.path.join(
    os.path.dirname(os.path.dirname(ML_DIR)),
    "cold_box_project",
    "cold_box",
    "cold_box_data.csv",
)

HORIZONS = {3: 15, 6: 30, 12: 60}  # 5-min steps -> minutes ahead
FEATURE_COLS = [
    "temp",
    "lag1",
    "lag2",
    "lag3",
    "lag4",
    "lag5",
    "lag6",
    "diff1",
    "diff3",
    "roll_mean6",
    "roll_std6",
    "ambient_temp_c",
    "thermal_gradient",
    "door_open",
    "door_open_roll6",
    "compressor_active",
]

_MODEL_CACHE: Optional[Dict[str, Any]] = None
_MODEL_MTIME: float = 0.0


def build_features_df(df):
    """Builds lag, rolling, and physical context features from a 5-min DataFrame."""
    import pandas as pd

    s = df["temp"].astype(float)
    X = pd.DataFrame({"temp": s}, index=df.index)
    for k in range(1, 7):
        X[f"lag{k}"] = s.shift(k)
    X["diff1"] = s.diff()
    X["diff3"] = s.diff(3)
    X["roll_mean6"] = s.rolling(6).mean()
    X["roll_std6"] = s.rolling(6).std().fillna(0.0)

    amb = df["ambient_temp_c"].astype(float).fillna(30.0)
    X["ambient_temp_c"] = amb
    X["thermal_gradient"] = amb - s
    door = df["door_open"].astype(float).fillna(0.0)
    X["door_open"] = door
    X["door_open_roll6"] = door.rolling(6, min_periods=1).sum()
    X["compressor_active"] = df["compressor_active"].astype(float).fillna(1.0)
    return X


def _resample_session(rows: List[Dict[str, Any]]):
    """Resamples a single contiguous telemetry list into uniform 5-minute buckets."""
    import pandas as pd

    if not rows:
        return pd.DataFrame()

    df = pd.DataFrame(rows)
    df["dt"] = pd.to_datetime(df["recorded_at_ms"], unit="ms", utc=True)
    df = df.sort_values("dt").set_index("dt")
    # Split into contiguous segments whenever offline gap > 30 minutes
    gaps = df.index.to_series().diff().dt.total_seconds().fillna(0)
    df["seg"] = (gaps > 1800).cumsum()

    segments = []
    for _, seg_df in df.groupby("seg"):
        agg = seg_df.resample("5min").agg({
            "temp": "mean",
            "ambient_temp_c": "mean",
            "door_open": "max",
            "compressor_active": "min",
        })
        # Interpolate at most 2 missing 5-min steps (10 mins)
        agg["temp"] = agg["temp"].interpolate(limit=2)
        agg["ambient_temp_c"] = agg["ambient_temp_c"].ffill().bfill().fillna(30.0)
        agg["door_open"] = agg["door_open"].fillna(0.0)
        agg["compressor_active"] = agg["compressor_active"].ffill().fillna(1.0)
        agg = agg.dropna(subset=["temp"])
        if len(agg) >= 8:
            segments.append(agg)
    return segments


def load_real_telemetry_frames() -> Tuple[List[Any], int]:
    """Loads and resamples real telemetry_logs from PostgreSQL/SQLite."""
    from ..database.coldchain_db import coldchain_db

    with coldchain_db.get_connection() as conn:
        cur = conn.execute("""
            SELECT device_id, recorded_at_ms, cargo_temp_c, ambient_temp_c,
                   door_status, compressor_active
            FROM telemetry_logs
            WHERE cargo_temp_c IS NOT NULL
            ORDER BY device_id ASC, recorded_at_ms ASC
        """)
        raw_rows = [dict(r) for r in cur.fetchall()]

    by_dev: Dict[str, List[Dict[str, Any]]] = {}
    for r in raw_rows:
        by_dev.setdefault(str(r["device_id"]), []).append({
            "recorded_at_ms": int(r["recorded_at_ms"]),
            "temp": float(r["cargo_temp_c"]),
            "ambient_temp_c": float(r["ambient_temp_c"]) if r.get("ambient_temp_c") is not None else None,
            "door_open": 1.0 if str(r.get("door_status", "")).upper() == "OPEN" else 0.0,
            "compressor_active": 1.0 if bool(r.get("compressor_active", True)) else 0.0,
        })

    all_segments = []
    for dev_rows in by_dev.values():
        all_segments.extend(_resample_session(dev_rows))
    return all_segments, len(raw_rows)


def load_simulated_frames() -> Tuple[List[Any], int]:
    """Loads simulated fault/excursion scenarios from cold_box_data.csv if available."""
    import pandas as pd

    if not os.path.exists(SIM_CSV_PATH):
        return [], 0

    df = pd.read_csv(SIM_CSV_PATH, parse_dates=["timestamp"])
    segments = []
    for _, g in df.groupby("box_name"):
        g = g.sort_values("timestamp").reset_index(drop=True)
        seg = pd.DataFrame({
            "temp": g["temperature"].astype(float),
            "ambient_temp_c": 32.0,
            "door_open": g["door_open"].astype(float),
            "compressor_active": (1 - g["power_fault"].astype(int)).astype(float),
        })
        if len(seg) >= 20:
            segments.append(seg)
    return segments, len(df)


def train_and_save_model(include_simulated: bool = True) -> Dict[str, Any]:
    """Trains Ridge & HistGradientBoosting models for +15m, +30m, +60m and saves joblib."""
    import joblib
    import pandas as pd
    from sklearn.ensemble import HistGradientBoostingRegressor
    from sklearn.linear_model import Ridge
    from sklearn.metrics import mean_absolute_error

    real_segs, real_rows = load_real_telemetry_frames()
    sim_segs, sim_rows = load_simulated_frames() if include_simulated else ([], 0)
    all_segs = real_segs + sim_segs

    if not all_segs:
        raise RuntimeError("No training segments available (need >= 40 mins of contiguous telemetry).")

    real_buckets = sum(len(s) for s in real_segs)
    models: Dict[int, Any] = {}
    metrics: Dict[str, Dict[str, float]] = {}

    for h, mins in HORIZONS.items():
        train_parts = []
        test_parts = []
        for seg in all_segs:
            X = build_features_df(seg)
            X["y"] = seg["temp"].shift(-h) - seg["temp"]
            X = X.dropna()
            if len(X) < 10:
                continue
            cut = int(len(X) * 0.8)
            train_parts.append(X.iloc[:cut])
            test_parts.append(X.iloc[cut:])

        tr = pd.concat(train_parts, ignore_index=True)
        te = pd.concat(test_parts, ignore_index=True)

        base_mae = float(mean_absolute_error(te["y"], [0.0] * len(te)))
        ridge = Ridge(alpha=1.0).fit(tr[FEATURE_COLS], tr["y"])
        gbm = HistGradientBoostingRegressor(max_iter=200, random_state=42).fit(tr[FEATURE_COLS], tr["y"])

        mae_r = float(mean_absolute_error(te["y"], ridge.predict(te[FEATURE_COLS])))
        mae_g = float(mean_absolute_error(te["y"], gbm.predict(te[FEATURE_COLS])))

        best_name = "HistGradientBoosting" if mae_g <= mae_r else "Ridge"
        models[h] = gbm if mae_g <= mae_r else ridge
        metrics[f"+{mins}m"] = {
            "baseline_mae": round(base_mae, 3),
            "ridge_mae": round(mae_r, 3),
            "gbm_mae": round(mae_g, 3),
            "selected": best_name,
            "train_samples": int(len(tr)),
            "test_samples": int(len(te)),
        }

    bundle = {
        "models": models,
        "feats": FEATURE_COLS,
        "metrics": metrics,
        "real_rows": real_rows,
        "real_buckets": real_buckets,
        "sim_rows": sim_rows,
        "trained_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    os.makedirs(ML_DIR, exist_ok=True)
    joblib.dump(bundle, MODEL_PATH)

    global _MODEL_CACHE, _MODEL_MTIME
    _MODEL_CACHE = bundle
    _MODEL_MTIME = os.path.getmtime(MODEL_PATH)
    return get_model_status()


def _load_bundle() -> Optional[Dict[str, Any]]:
    global _MODEL_CACHE, _MODEL_MTIME
    if not os.path.exists(MODEL_PATH):
        return None
    try:
        mtime = os.path.getmtime(MODEL_PATH)
        if _MODEL_CACHE is None or mtime != _MODEL_MTIME:
            import joblib

            _MODEL_CACHE = joblib.load(MODEL_PATH)
            _MODEL_MTIME = mtime
        return _MODEL_CACHE
    except Exception as exc:
        logger.warning("Unable to load ML model %s: %s", MODEL_PATH, exc)
        return None


def get_model_status() -> Dict[str, Any]:
    bundle = _load_bundle()
    if not bundle:
        return {"loaded": False, "model_path": MODEL_PATH}
    return {
        "loaded": True,
        "trained_at": bundle.get("trained_at"),
        "real_rows": bundle.get("real_rows", 0),
        "real_buckets": bundle.get("real_buckets", 0),
        "sim_rows": bundle.get("sim_rows", 0),
        "metrics": bundle.get("metrics", {}),
    }


def predict_ml_horizons(
    samples: List[Dict[str, Any]],
) -> Optional[Tuple[float, float, float, Dict[str, Any]]]:
    """
    Resamples recent samples into 5-minute steps and predicts (+15m, +30m, +60m).
    Returns None if insufficient contiguous history (< 7 five-min buckets) or model unavailable.
    """
    bundle = _load_bundle()
    if not bundle:
        return None

    rows = [
        {
            "recorded_at_ms": int(s["recorded_at_ms"]),
            "temp": float(s["cargo_temp_c"]),
            "ambient_temp_c": float(s["ambient_temp_c"]) if s.get("ambient_temp_c") is not None else None,
            "door_open": 1.0 if str(s.get("door_status", "")).upper() == "OPEN" else 0.0,
            "compressor_active": 1.0 if bool(s.get("compressor_active", True)) else 0.0,
        }
        for s in samples
        if s.get("cargo_temp_c") is not None and s.get("recorded_at_ms") is not None
    ]
    if len(rows) < 7:
        return None

    segments = _resample_session(rows)
    if not segments:
        return None

    latest_seg = segments[-1]
    if len(latest_seg) < 7:
        return None

    X = build_features_df(latest_seg).dropna()
    if X.empty:
        return None

    x_last = X.iloc[[-1]][bundle["feats"]]
    curr_t = float(latest_seg["temp"].iloc[-1])
    models = bundle["models"]
    p15 = round(curr_t + float(models[3].predict(x_last)[0]), 2)
    p30 = round(curr_t + float(models[6].predict(x_last)[0]), 2)
    p60 = round(curr_t + float(models[12].predict(x_last)[0]), 2)
    return p15, p30, p60, {
        "model_source": "ML (HistGBM/Ridge)",
        "trained_at": bundle.get("trained_at"),
    }
