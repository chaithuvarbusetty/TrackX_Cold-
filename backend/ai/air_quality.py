"""
AI Model #5 (Phase 1): Multi-Sensor Air Quality, Spoilage & Root-Cause Intelligence.

Combines Temperature + Humidity + CO2 + PM2.5 + VOC (when present) to:
  1. Compute drift-adjusted VOC (`voc_rel`) and rule-based environmental health score (0-100).
  2. Diagnose cross-sensor root causes (lid/door open, early spoilage, ventilation, smoke/dust, leak).
  3. Run trained ML forecasts (+5/+15/+30/+60m + p95/p05 risk bounds) and IsolationForest
     multi-sensor anomaly detection from `metrics_models.joblib` when history is sufficient.
  4. Degrade safely when CO2/VOC/PM2.5 sensors are not attached to a device.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional

import numpy as np
import pandas as pd

from ._utils import extract_env_reading, to_utc
from .ml_registry import MLModelRegistry


class AirQualityIntelligence:
    """Multi-sensor environment & spoilage evaluation."""

    CURVES = {
        "co2_ppm": ([400, 800, 1000, 1500, 2500], [100, 100, 75, 30, 0]),
        "pm25": ([0, 5, 15, 35, 75], [100, 100, 75, 40, 0]),
        "humidity": ([10, 20, 30, 40, 60, 70, 80, 90], [20, 40, 70, 100, 100, 70, 40, 20]),
        "temperature": ([15, 18, 20, 25, 28, 32], [20, 60, 100, 100, 60, 20]),
        "voc_rel": ([0, 1.5, 2.5, 5.0], [100, 100, 55, 0]),
    }
    WEIGHTS = {
        "co2_ppm": 0.25,
        "pm25": 0.30,
        "humidity": 0.15,
        "temperature": 0.15,
        "voc_rel": 0.15,
    }

    @classmethod
    def compute_env_health_score(cls, reading: Dict[str, Optional[float]]) -> Optional[float]:
        """Compute weighted 0-100 environmental score from available non-null sensors."""
        num = 0.0
        den = 0.0
        for key, weight in cls.WEIGHTS.items():
            val = reading.get(key)
            if val is None or np.isnan(val):
                continue
            xs, ys = cls.CURVES[key]
            sub = float(np.interp(val, xs, ys))
            num += sub * weight
            den += weight
        if den <= 0.0:
            return None
        return round(num / den, 2)

    @classmethod
    def _build_env_frame(cls, current: Any, history: List[Any]) -> pd.DataFrame:
        rows = []
        for pkt in list(history) + [current]:
            ts = to_utc(getattr(pkt, "timestamp", None))
            if ts is None:
                continue
            r = extract_env_reading(pkt)
            r["timestamp"] = ts
            rows.append(r)

        if not rows:
            return pd.DataFrame()

        df = pd.DataFrame(rows).drop_duplicates(subset=["timestamp"], keep="last")
        df = df.set_index("timestamp").sort_index()
        for num_col in ("temperature", "humidity", "co2_ppm", "pm25", "voc_alcohol"):
            if num_col in df.columns:
                df[num_col] = pd.to_numeric(df[num_col], errors="coerce")

        # Strictly causal VOC baseline
        if df["voc_alcohol"].notna().any():
            voc_base = df["voc_alcohol"].rolling(2016, min_periods=1).quantile(0.10)
            df["voc_rel"] = (df["voc_alcohol"] / voc_base.clip(lower=0.1)).clip(upper=20.0)
        else:
            df["voc_rel"] = np.nan

        df["health_score"] = [
            cls.compute_env_health_score(
                {
                    "co2_ppm": row.co2_ppm,
                    "pm25": row.pm25,
                    "humidity": row.humidity,
                    "temperature": row.temperature,
                    "voc_rel": row.voc_rel,
                }
            )
            for row in df.itertuples()
        ]
        return df

    @classmethod
    def _diagnose_event(
        cls,
        df: pd.DataFrame,
        latest: Dict[str, Optional[float]],
        ml_anomaly: bool,
    ) -> Dict[str, Any]:
        """Cross-sensor root-cause classification from joint Temp/CO2/VOC/PM2.5 patterns."""
        temp_d1 = float(df["temperature"].diff().iloc[-1]) if len(df) >= 2 and pd.notna(df["temperature"].diff().iloc[-1]) else 0.0
        co2_d1 = float(df["co2_ppm"].diff().iloc[-1]) if len(df) >= 2 and pd.notna(df["co2_ppm"].diff().iloc[-1]) else 0.0
        voc_d1 = float(df["voc_rel"].diff().iloc[-1]) if len(df) >= 2 and pd.notna(df["voc_rel"].diff().iloc[-1]) else 0.0
        pm_d3 = float(df["pm25"].diff(3).iloc[-1]) if len(df) >= 4 and pd.notna(df["pm25"].diff(3).iloc[-1]) else 0.0

        co2 = latest.get("co2_ppm")
        voc_rel = latest.get("voc_rel")
        pm25 = latest.get("pm25")

        # 1. Door / Lid Open: sudden temperature jump + CO2 flush toward ambient
        if temp_d1 >= 0.8 and co2_d1 <= -40.0:
            return {
                "event_type": "LID_OR_DOOR_OPEN",
                "risk_score": 65.0,
                "reason": f"Temp jumped {temp_d1:+.2f}°C while CO2 dropped {co2_d1:+.0f} ppm.",
                "recommended_action": "Verify cargo door/lid is closed and latched.",
            }

        # 2. Early Spoilage / Fermentation: elevated VOC + rising/high CO2
        if voc_rel is not None and voc_rel >= 2.8 and (co2_d1 >= 25.0 or (co2 is not None and co2 >= 800.0)):
            return {
                "event_type": "EARLY_SPOILAGE_RISK",
                "risk_score": 82.0,
                "reason": f"Elevated VOC ({voc_rel:.2f}x baseline) paired with high/rising CO2 ({co2 or 0:.0f} ppm).",
                "recommended_action": "Inspect perishable cargo for early spoilage or fermentation.",
            }

        # 3. Chemical / Packaging / Refrigerant Leak: isolated VOC surge
        if voc_rel is not None and (voc_rel >= 4.0 or voc_d1 >= 2.0):
            return {
                "event_type": "CHEMICAL_OR_LEAK_VOC_SPIKE",
                "risk_score": 78.0,
                "reason": f"Sharp VOC surge detected ({voc_rel:.2f}x baseline, delta {voc_d1:+.2f}).",
                "recommended_action": "Inspect container for broken packaging, chemical spill, or refrigerant leak.",
            }

        # 4. Smoke / Dust / Particulate Spike
        if (pm25 is not None and pm25 >= 35.0) or pm_d3 >= 12.0:
            return {
                "event_type": "PARTICULATE_SMOKE_SPIKE",
                "risk_score": 70.0,
                "reason": f"Elevated PM2.5 ({pm25 or 0:.1f} ug/m3, 15m delta {pm_d3:+.1f}).",
                "recommended_action": "Check ventilation filters and inspect for dust or smoke intrusion.",
            }

        # 5. Poor Ventilation / High CO2 Buildup
        if co2 is not None and co2 >= 1000.0:
            return {
                "event_type": "POOR_VENTILATION_HIGH_CO2",
                "risk_score": 60.0,
                "reason": f"CO2 buildup reached {co2:.0f} ppm.",
                "recommended_action": "Increase ventilation or inspect produce respiration load.",
            }

        # 6. Unsupervised multi-sensor anomaly caught by IsolationForest
        if ml_anomaly:
            return {
                "event_type": "MULTISENSOR_ANOMALY",
                "risk_score": 55.0,
                "reason": "Unusual joint Temp/Humidity/CO2/PM2.5/VOC pattern flagged by ML anomaly model.",
                "recommended_action": "Review multi-sensor telemetry trends and inspect cargo enclosure.",
            }

        return {
            "event_type": "OPTIMAL",
            "risk_score": 0.0,
            "reason": "Multi-sensor environmental readings are within normal operating patterns.",
            "recommended_action": "Continue normal monitoring.",
        }

    @classmethod
    def evaluate(
        cls,
        current: Any,
        history: List[Any],
    ) -> Dict[str, Any]:
        latest_raw = extract_env_reading(current)
        has_gas_or_air = any(
            latest_raw[k] is not None for k in ("humidity", "co2_ppm", "pm25", "voc_alcohol")
        )

        if not has_gas_or_air:
            return {
                "available": False,
                "event_type": "NOT_EQUIPPED",
                "risk_score": 0.0,
                "risk_level": "LOW",
                "env_health_score_100": None,
                "ml_anomaly_detected": False,
                "ml_anomaly_score": None,
                "forecasts": {},
                "reason": "No CO2, VOC, PM2.5, or humidity sensors attached on this packet.",
                "recommended_action": "No air-quality action required.",
                "mode": "unavailable",
            }

        df = cls._build_env_frame(current, history)
        last_row = df.iloc[-1]
        latest = {
            "temperature": None if pd.isna(last_row["temperature"]) else round(float(last_row["temperature"]), 2),
            "humidity": None if pd.isna(last_row["humidity"]) else round(float(last_row["humidity"]), 2),
            "co2_ppm": None if pd.isna(last_row["co2_ppm"]) else round(float(last_row["co2_ppm"]), 1),
            "pm25": None if pd.isna(last_row["pm25"]) else round(float(last_row["pm25"]), 2),
            "voc_alcohol": None if pd.isna(last_row["voc_alcohol"]) else round(float(last_row["voc_alcohol"]), 3),
            "voc_rel": None if pd.isna(last_row["voc_rel"]) else round(float(last_row["voc_rel"]), 2),
        }
        env_health = None if pd.isna(last_row["health_score"]) else round(float(last_row["health_score"]), 1)

        forecasts: Dict[str, Dict[str, Any]] = {}
        ml_anomaly = False
        ml_anomaly_score: Optional[float] = None
        mode = "rule_signature"

        bundle = MLModelRegistry.get_env_bundle()
        if bundle is not None:
            anom_model = bundle.get("anomaly_model")
            anom_cols = bundle.get("anomaly_features", [])
            if anom_model is not None and anom_cols:
                anom_X = MLModelRegistry.build_env_anomaly_row(df, anom_cols)
                if anom_X is not None:
                    ml_anomaly = bool(anom_model.predict(anom_X)[0] == -1)
                    ml_anomaly_score = round(float(-anom_model.decision_function(anom_X)[0]), 4)
                    mode = "hybrid_ml_anomaly"

            feat_cols = bundle.get("forecast_features", [])
            point_models = bundle.get("point_models", {})
            risk_models = bundle.get("risk_models", {})
            bounds = bundle.get("bounds", {})

            if feat_cols and point_models:
                df_5m = df.resample("5min").mean().interpolate(limit=6)
                feat_X = MLModelRegistry.build_env_forecast_row(df_5m, feat_cols)
                if feat_X is not None:
                    mode = "hybrid_ml_full"
                    for target in bundle.get("targets", []):
                        curr_val = float(df_5m[target].iloc[-1])
                        lo, hi = bounds.get(target, (-1e9, 1e9))
                        t_preds: Dict[str, Any] = {}
                        for h in bundle.get("horizons", [1, 3, 6, 12]):
                            mins = h * 5
                            pm = point_models.get((target, h))
                            rm = risk_models.get((target, h))
                            if pm is not None:
                                p_val = float(np.clip(curr_val + pm.predict(feat_X)[0], lo, hi))
                                entry = {"predicted": round(p_val, 2)}
                                if rm is not None:
                                    b_val = float(np.clip(curr_val + rm.predict(feat_X)[0], lo, hi))
                                    b_key = "p05_lower" if target == "health_score" else "p95_upper"
                                    entry[b_key] = round(b_val, 2)
                                t_preds[f"{mins}m"] = entry
                        if t_preds:
                            forecasts[target] = t_preds

        diagnosis = cls._diagnose_event(df, latest, ml_anomaly)
        risk_score = diagnosis["risk_score"]

        if env_health is not None and env_health < 75.0:
            risk_score = max(risk_score, round(min(100.0, (100.0 - env_health) * 1.5), 1))

        risk_level = (
            "CRITICAL" if risk_score >= 80
            else "HIGH" if risk_score >= 60
            else "MEDIUM" if risk_score >= 35
            else "LOW"
        )

        co2_valid = df["co2_ppm"].dropna()
        voc_valid = df["voc_alcohol"].dropna()
        gas_samples = max(int(len(co2_valid)), int(len(voc_valid)))
        calibration = {
            "samples_collected": gas_samples,
            "target_samples": 2016,
            "status": "CALIBRATED" if gas_samples >= 50 else "CALIBRATING",
            "co2_baseline_ppm": round(float(co2_valid.quantile(0.10)), 1) if len(co2_valid) > 0 else None,
            "voc_baseline_raw": round(float(voc_valid.quantile(0.10)), 3) if len(voc_valid) > 0 else None,
        }

        return {
            "available": True,
            "readings": latest,
            "env_health_score_100": env_health,
            "event_type": diagnosis["event_type"],
            "risk_score": round(float(risk_score), 1),
            "risk_level": risk_level,
            "ml_anomaly_detected": ml_anomaly,
            "ml_anomaly_score": ml_anomaly_score,
            "forecasts": forecasts,
            "calibration": calibration,
            "reason": diagnosis["reason"],
            "recommended_action": diagnosis["recommended_action"],
            "mode": mode,
        }
