"""
Phase 2 MLOps: Online Feature Drift & Live Accuracy Monitor.

Detects:
  1. Input feature shift (z-score drift vs. training mean/std & Population Stability Index)
  2. Realized live prediction error degradation vs. persistence baseline
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional
import numpy as np


class DriftMonitor:
    """Computes online feature drift and triggers retrain recommendations."""

    Z_WARN_THRESHOLD = 2.5
    Z_CRITICAL_THRESHOLD = 4.0
    PSI_WARN_THRESHOLD = 0.15
    PSI_CRITICAL_THRESHOLD = 0.25

    @staticmethod
    def compute_psi(
        reference_edges: List[float],
        reference_props: List[float],
        live_values: np.ndarray,
    ) -> float:
        """Population Stability Index (PSI) between training bins and live window."""
        if len(live_values) < 10 or len(reference_edges) < 2:
            return 0.0
        edges = np.array(reference_edges, dtype=float)
        edges[0] = -np.inf
        edges[-1] = np.inf
        counts, _ = np.histogram(live_values, bins=edges)
        live_props = np.clip(counts / max(1, len(live_values)), 1e-4, 1.0)
        ref_props = np.clip(np.array(reference_props, dtype=float), 1e-4, 1.0)
        return float(np.sum((live_props - ref_props) * np.log(live_props / ref_props)))

    @classmethod
    def check_point_drift(
        cls,
        feature_snapshot: Optional[Dict[str, float]],
        reference_stats: Optional[Dict[str, Dict[str, float]]],
    ) -> Dict[str, Any]:
        """Lightweight per-packet z-score shift check against training reference stats."""
        if not feature_snapshot or not reference_stats:
            return {
                "status": "NO_REFERENCE",
                "drifted_features": [],
                "max_z_score": 0.0,
            }

        drifted = []
        max_z = 0.0
        for feat, val in feature_snapshot.items():
            ref = reference_stats.get(feat)
            if not ref or val is None:
                continue
            std = max(float(ref.get("std", 0.0)), 1e-4)
            mean = float(ref.get("mean", 0.0))
            z = abs(float(val) - mean) / std
            if z > max_z:
                max_z = z
            if z >= cls.Z_WARN_THRESHOLD:
                drifted.append({"feature": feat, "z_score": round(z, 2), "value": round(float(val), 4)})

        drifted.sort(key=lambda d: d["z_score"], reverse=True)
        if max_z >= cls.Z_CRITICAL_THRESHOLD or len(drifted) >= 4:
            status = "DRIFT_CRITICAL"
        elif drifted:
            status = "DRIFT_WARNING"
        else:
            status = "OK"

        return {
            "status": status,
            "drifted_features": drifted[:5],
            "max_z_score": round(max_z, 2),
        }

    @classmethod
    def evaluate_window_drift(
        cls,
        live_feature_rows: List[Dict[str, float]],
        reference_stats: Dict[str, Dict[str, Any]],
        live_accuracy: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """Batch drift report across recent predictions + live realized accuracy."""
        psi_scores: Dict[str, float] = {}
        retrain_reasons: List[str] = []

        if live_feature_rows:
            for feat, ref in reference_stats.items():
                edges = ref.get("bin_edges")
                props = ref.get("bin_props")
                if not edges or not props:
                    continue
                vals = np.array(
                    [r[feat] for r in live_feature_rows if feat in r and r[feat] is not None],
                    dtype=float,
                )
                if len(vals) >= 10:
                    psi = cls.compute_psi(edges, props, vals)
                    psi_scores[feat] = round(psi, 4)
                    if psi >= cls.PSI_CRITICAL_THRESHOLD:
                        retrain_reasons.append(f"Feature '{feat}' PSI={psi:.3f} (>= {cls.PSI_CRITICAL_THRESHOLD})")

        if live_accuracy:
            for h_key, h_stat in live_accuracy.get("horizons", {}).items():
                if h_stat.get("samples", 0) >= 20 and h_stat.get("gain_vs_persistence_pct", 0.0) < 0.0:
                    retrain_reasons.append(
                        f"Live {h_key} MAE ({h_stat['ml_mae']}) worse than persistence ({h_stat['persistence_mae']})"
                    )
            far = live_accuracy.get("false_alarm_rate_pct")
            if far is not None and far > 30.0:
                retrain_reasons.append(f"Operator false-alarm rate elevated at {far:.1f}%")

        max_psi = max(psi_scores.values()) if psi_scores else 0.0
        if retrain_reasons:
            status = "RETRAIN_RECOMMENDED"
        elif max_psi >= cls.PSI_WARN_THRESHOLD:
            status = "DRIFT_WARNING"
        else:
            status = "OK"

        return {
            "status": status,
            "max_psi": round(max_psi, 4),
            "psi_by_feature": psi_scores,
            "retrain_reasons": retrain_reasons,
            "samples_evaluated": len(live_feature_rows),
        }
