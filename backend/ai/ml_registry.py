"""
Thread-safe singleton loader for trained scikit-learn / joblib ML bundles (Phase 2).

Manages:
  - `metrics_models.joblib`: Multivariate Temp/Humidity/CO2/PM2.5/VOC/Health forecasts + IsolationForest
  - `models.joblib`: Per-cargo cold-box temperature forecasts
  - `incident_models.joblib`: Supervised cold-box root-cause & 30-min excursion classifiers + drift reference stats
"""

from __future__ import annotations

import logging
import os
import threading
from pathlib import Path
from typing import Any, Dict, List, Optional

import joblib
import numpy as np
import pandas as pd

logger = logging.getLogger(__name__)


class MLModelRegistry:
    _lock = threading.Lock()
    _env_bundle: Optional[Dict[str, Any]] = None
    _env_loaded: bool = False
    _cold_box_bundle: Optional[Dict[str, Any]] = None
    _cold_box_loaded: bool = False
    _incident_bundle: Optional[Dict[str, Any]] = None
    _incident_loaded: bool = False

    DEFAULT_ENV_PATH = os.environ.get("TRACX_ENV_MODEL_PATH", "metrics_models.joblib")
    DEFAULT_COLD_BOX_PATH = os.environ.get("TRACX_COLD_BOX_MODEL_PATH", "models.joblib")
    DEFAULT_INCIDENT_PATH = os.environ.get("TRACX_INCIDENT_MODEL_PATH", "incident_models.joblib")

    @classmethod
    def _resolve_path(cls, path_str: str) -> Optional[Path]:
        candidates = [
            Path(path_str),
            Path(__file__).resolve().parent / path_str,
            Path(__file__).resolve().parent.parent / path_str,
            Path(__file__).resolve().parent.parent / "ml" / Path(path_str).name,
            Path(__file__).resolve().parent.parent / "artifacts" / Path(path_str).name,
        ]
        for p in candidates:
            if p.is_file():
                return p
        return None

    @classmethod
    def get_env_bundle(cls, path: Optional[str] = None) -> Optional[Dict[str, Any]]:
        if cls._env_loaded and path is None:
            return cls._env_bundle
        with cls._lock:
            if cls._env_loaded and path is None:
                return cls._env_bundle
            target = cls._resolve_path(path or cls.DEFAULT_ENV_PATH)
            cls._env_bundle = cls._safe_load(target, "env")
            cls._env_loaded = True
            return cls._env_bundle

    @classmethod
    def get_cold_box_bundle(cls, path: Optional[str] = None) -> Optional[Dict[str, Any]]:
        if cls._cold_box_loaded and path is None:
            return cls._cold_box_bundle
        with cls._lock:
            if cls._cold_box_loaded and path is None:
                return cls._cold_box_bundle
            target = cls._resolve_path(path or cls.DEFAULT_COLD_BOX_PATH)
            cls._cold_box_bundle = cls._safe_load(target, "cold-box")
            cls._cold_box_loaded = True
            return cls._cold_box_bundle

    @classmethod
    def get_incident_bundle(cls, path: Optional[str] = None) -> Optional[Dict[str, Any]]:
        if cls._incident_loaded and path is None:
            return cls._incident_bundle
        with cls._lock:
            if cls._incident_loaded and path is None:
                return cls._incident_bundle
            target = cls._resolve_path(path or cls.DEFAULT_INCIDENT_PATH)
            cls._incident_bundle = cls._safe_load(target, "incident")
            cls._incident_loaded = True
            return cls._incident_bundle

    @staticmethod
    def _safe_load(target: Optional[Path], label: str) -> Optional[Dict[str, Any]]:
        if target is None:
            return None
        try:
            bundle = joblib.load(target)
            logger.info("Loaded TracX %s ML bundle from %s", label, target)
            return bundle
        except Exception as exc:
            logger.warning("Failed to load %s ML bundle %s: %s", label, target, exc)
            return None

    @classmethod
    def reset(cls) -> None:
        """Clear cached bundles so updated artifacts are hot-reloaded on next call."""
        with cls._lock:
            cls._env_bundle = None
            cls._env_loaded = False
            cls._cold_box_bundle = None
            cls._cold_box_loaded = False
            cls._incident_bundle = None
            cls._incident_loaded = False

    @classmethod
    def reload_all(cls) -> Dict[str, bool]:
        """Force reload all bundles and return load-success flags."""
        cls.reset()
        return {
            "env_bundle": cls.get_env_bundle() is not None,
            "cold_box_bundle": cls.get_cold_box_bundle() is not None,
            "incident_bundle": cls.get_incident_bundle() is not None,
        }

    @classmethod
    def predict_cold_box_temperature(
        cls,
        temps: List[float],
        cargo_type: Optional[str] = None,
    ) -> Optional[Dict[int, float]]:
        if len(temps) < 7:
            return None
        bundle = cls.get_cold_box_bundle()
        if not bundle or "models" not in bundle or "feats" not in bundle:
            return None

        box_key = (cargo_type or "vaccine").lower()
        models = bundle["models"]
        if (box_key, 3) not in models:
            box_key = "vaccine"
            if (box_key, 3) not in models:
                return None

        s = pd.Series(temps, dtype=float)
        X = pd.DataFrame({"temp": s})
        for k in range(1, 7):
            X[f"lag{k}"] = s.shift(k)
        X["diff1"] = s.diff()
        X["diff3"] = s.diff(3)
        X["roll_mean6"] = s.rolling(6).mean()
        X["roll_std6"] = s.rolling(6).std()

        last_row = X.iloc[[-1]][bundle["feats"]]
        if last_row.isna().any().any():
            return None

        out: Dict[int, float] = {}
        for h, mins in [(3, 15), (6, 30), (12, 60)]:
            model = models.get((box_key, h))
            if model is not None:
                out[mins] = round(float(model.predict(last_row)[0]), 2)
        return out if len(out) == 3 else None

    @staticmethod
    def build_env_forecast_row(df: pd.DataFrame, feat_cols: List[str]) -> Optional[pd.DataFrame]:
        sensors = ["temperature", "humidity", "co2_ppm", "pm25", "voc_rel"]
        if len(df) < 24:
            return None
        for col in sensors + ["health_score"]:
            if col not in df.columns or df[col].iloc[-24:].isna().any():
                return None

        X = pd.DataFrame(index=df.index)
        for col in sensors + ["health_score"]:
            s = df[col]
            X[col] = s
            X[f"{col}_lag1"] = s.shift(1)
            X[f"{col}_lag3"] = s.shift(3)
            X[f"{col}_diff1"] = s.diff(1)
            X[f"{col}_diff3"] = s.diff(3)
            X[f"{col}_diff6"] = s.diff(6)
            X[f"{col}_rm6"] = s.rolling(6).mean()
            X[f"{col}_rstd6"] = s.rolling(6).std()
            X[f"{col}_rm24"] = s.rolling(24).mean()

        a, b = 17.62, 243.12
        rh = df["humidity"].clip(lower=1.0, upper=100.0)
        gamma = (a * df["temperature"]) / (b + df["temperature"]) + np.log(rh / 100.0)
        X["dew_point"] = (b * gamma) / (a - gamma)
        X["temp_dew_spread"] = df["temperature"] - X["dew_point"]
        X["co2_above_400"] = (df["co2_ppm"] - 400.0).clip(lower=0.0)
        X["voc_x_temp"] = df["voc_rel"] * df["temperature"]

        hour = df.index.hour + df.index.minute / 60.0
        X["hour_sin"] = np.sin(2.0 * np.pi * hour / 24.0)
        X["hour_cos"] = np.cos(2.0 * np.pi * hour / 24.0)
        X["dow_sin"] = np.sin(2.0 * np.pi * df.index.dayofweek / 7.0)
        X["dow_cos"] = np.cos(2.0 * np.pi * df.index.dayofweek / 7.0)

        row = X.iloc[[-1]][feat_cols]
        return None if row.isna().any().any() else row

    @staticmethod
    def build_env_anomaly_row(df: pd.DataFrame, anom_cols: List[str]) -> Optional[pd.DataFrame]:
        if len(df) < 4:
            return None
        anom = pd.DataFrame(
            {
                "temp_diff1": df["temperature"].diff(1),
                "temp_diff3": df["temperature"].diff(3),
                "hum_diff1": df["humidity"].diff(1),
                "co2_diff1": df["co2_ppm"].diff(1),
                "co2_diff3": df["co2_ppm"].diff(3),
                "pm25_diff1": df["pm25"].diff(1),
                "pm25_diff3": df["pm25"].diff(3),
                "voc_rel": df["voc_rel"],
                "voc_diff1": df["voc_rel"].diff(1),
                "voc_diff3": df["voc_rel"].diff(3),
            },
            index=df.index,
        )
        row = anom.iloc[[-1]][anom_cols]
        return None if row.isna().any().any() else row
