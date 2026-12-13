"""
Phase 2 Supervised Incident & Excursion Probability Classifier.

Uses 23 scale-invariant thermal & compressor-hysteresis features normalized by
each device's configured safe band (`target_min_c` .. `target_max_c`), allowing
one unified model to classify across all cargo profiles:
  - Head A: Real-time root-cause event -> NORMAL | DOOR_OPEN | POWER_FAULT
  - Head B: Calibrated 30-min excursion probability (0 - 100%)
"""

from __future__ import annotations

from datetime import datetime
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import pandas as pd

from ._utils import to_utc
from .ml_registry import MLModelRegistry

EVENT_CLASS_NAMES = {
    0: "NORMAL",
    1: "DOOR_OPEN",
    2: "POWER_FAULT",
}


def build_scale_invariant_features(
    temps: pd.Series,
    lo: float,
    hi: float,
) -> pd.DataFrame:
    """
    Build 23 scale-invariant features normalized to [lo, hi] safe band.
    Shared by both training (`train_incident_classifiers.py`) and live inference.
    """
    band = max(float(hi) - float(lo), 0.5)
    mid = (float(lo) + float(hi)) / 2.0
    s = temps.astype(float)
    pos = (s - lo) / band

    X = pd.DataFrame(index=s.index)
    X["pos_in_band"] = pos
    X["dist_to_mid_norm"] = (s - mid) / band
    X["margin_hi_norm"] = (hi - s) / band
    X["band_width"] = band

    for k in (1, 2, 3, 6, 12):
        X[f"diff{k}_norm"] = s.diff(k) / band

    X["accel1_norm"] = (s.diff(1) - s.diff(1).shift(1)) / band

    rm6 = s.rolling(6).mean()
    rs6 = s.rolling(6).std()
    rm12 = s.rolling(12).mean()
    rs12 = s.rolling(12).std()

    X["rm6_pos"] = (rm6 - lo) / band
    X["rs6_norm"] = rs6 / band
    X["rm12_pos"] = (rm12 - lo) / band
    X["rs12_norm"] = rs12 / band
    X["zscore_12"] = (s - rm12) / rs12.clip(lower=0.05)

    above_75 = (pos > 0.75).astype(int)
    X["steps_above_75_6"] = above_75.rolling(6).sum()
    X["steps_above_75_12"] = above_75.rolling(12).sum()

    inc = (s.diff(1) > 0.02).astype(int)
    X["rising_count_6"] = inc.rolling(6).sum()
    X["rising_count_12"] = inc.rolling(12).sum()
    X["warming_above_75"] = ((pos > 0.75) & (s.diff(1) > 0)).astype(float)

    step_vol = s.diff(1).abs().rolling(12).median().clip(lower=0.05)
    X["jump_ratio"] = s.diff(1) / step_vol
    X["min_pos_6"] = pos.rolling(6).min()
    X["max_pos_6"] = pos.rolling(6).max()
    return X


def build_excursion_context_features(
    temps: pd.Series,
    lo: float,
    hi: float,
    door_open: Optional[pd.Series] = None,
    compressor_active: Optional[pd.Series] = None,
    ambient_temp_c: Optional[pd.Series] = None,
    dt_minutes: float = 5.0,
) -> pd.DataFrame:
    """
    29-feature matrix for Head B (30-min excursion probability):
      23 scale-invariant thermal features + 6 operational streak/ambient/slope features.
    """
    X = build_scale_invariant_features(temps, lo=lo, hi=hi)
    n = len(X)
    s = temps.astype(float)

    if door_open is not None:
        d = pd.Series(door_open, index=X.index).fillna(0).astype(int).clip(0, 1)
    else:
        d = pd.Series(np.zeros(n, dtype=int), index=X.index)

    if compressor_active is not None:
        comp_on = pd.Series(compressor_active, index=X.index).fillna(1).astype(int).clip(0, 1)
    else:
        comp_on = pd.Series(np.ones(n, dtype=int), index=X.index)
    comp_off = 1 - comp_on

    if ambient_temp_c is not None:
        amb = pd.Series(ambient_temp_c, index=X.index).astype(float).ffill().bfill().fillna(28.0)
    else:
        amb = pd.Series(np.full(n, 28.0, dtype=float), index=X.index)

    # Consecutive streak durations (reset to 0 when flag == 0)
    d_grp = (d != d.shift(1, fill_value=0)).cumsum()
    d_streak = d.groupby(d_grp).cumcount() + 1
    X["door_open_flag"] = d.astype(float)
    X["door_open_streak_min"] = (d * d_streak * float(dt_minutes)).astype(float)

    c_grp = (comp_off != comp_off.shift(1, fill_value=0)).cumsum()
    c_streak = comp_off.groupby(c_grp).cumcount() + 1
    X["compressor_off_flag"] = comp_off.astype(float)
    X["compressor_off_streak_min"] = (comp_off * c_streak * float(dt_minutes)).astype(float)

    X["ambient_delta_c"] = (amb - s).astype(float)
    X["slope_c_per_min"] = (s.diff(1).fillna(0.0) / max(float(dt_minutes), 0.5)).astype(float)
    return X


class IncidentClassifier:
    """Supervised cold-box root-cause & 30-min excursion probability inference."""

    MIN_SAMPLES = 13

    @classmethod
    def _extract_series(
        cls,
        current: Any,
        history: List[Any],
    ) -> Tuple[List[float], List[int], List[int], List[Optional[float]], float, float, float]:
        temp_obj = getattr(current, "temperature", None)
        lo = float(temp_obj.target_min_c) if (temp_obj and temp_obj.target_min_c is not None) else 2.0
        hi = float(temp_obj.target_max_c) if (temp_obj and temp_obj.target_max_c is not None) else 8.0

        ts_map: Dict[datetime, Tuple[float, int, int, Optional[float]]] = {}
        for pkt in list(history) + [current]:
            if pkt is None:
                continue
            t_obj = getattr(pkt, "temperature", None)
            ts = to_utc(getattr(pkt, "timestamp", None))
            if t_obj is None or t_obj.cargo_temp_c is None or ts is None:
                continue
            try:
                temp_val = float(t_obj.cargo_temp_c)
            except (TypeError, ValueError):
                continue
            door_val = 1 if bool(getattr(pkt, "door_open", False)) else 0
            pn = getattr(pkt, "power_network", None)
            ext_pwr = getattr(pn, "external_power_connected", None) if pn is not None else None
            comp_val = 0 if ext_pwr is False else 1
            amb_raw = getattr(t_obj, "ambient_temp_c", None)
            amb_val = float(amb_raw) if amb_raw is not None else None
            ts_map[ts] = (temp_val, door_val, comp_val, amb_val)

        ordered_ts = sorted(ts_map.keys())[-30:]
        dt_min = 5.0
        if len(ordered_ts) >= 2:
            diffs = [
                (ordered_ts[i] - ordered_ts[i - 1]).total_seconds() / 60.0
                for i in range(1, len(ordered_ts))
                if (ordered_ts[i] - ordered_ts[i - 1]).total_seconds() > 0
            ]
            if diffs:
                dt_min = max(0.5, min(15.0, float(np.median(diffs))))

        temps = [ts_map[k][0] for k in ordered_ts]
        doors = [ts_map[k][1] for k in ordered_ts]
        comps = [ts_map[k][2] for k in ordered_ts]
        ambs = [ts_map[k][3] for k in ordered_ts]
        return temps, doors, comps, ambs, lo, hi, dt_min

    @classmethod
    def classify(
        cls,
        current: Any,
        history: List[Any],
    ) -> Dict[str, Any]:
        temps, doors, comps, ambs, lo, hi, dt_min = cls._extract_series(current, history)
        if len(temps) < cls.MIN_SAMPLES:
            return {
                "available": False,
                "mode": "insufficient_history",
                "predicted_event": "UNKNOWN",
                "event_confidence_pct": 0.0,
                "event_probabilities": {},
                "excursion_prob_30m_pct": None,
                "excursion_gate_confirmed": False,
                "risk_score": 0.0,
                "feature_snapshot": None,
                "reason": f"Need at least {cls.MIN_SAMPLES} temperature samples (have {len(temps)}).",
            }

        X_all = build_excursion_context_features(
            pd.Series(temps, dtype=float),
            lo=lo,
            hi=hi,
            door_open=pd.Series(doors, dtype=int),
            compressor_active=pd.Series(comps, dtype=int),
            ambient_temp_c=pd.Series(ambs, dtype=float),
            dt_minutes=dt_min,
        )
        last_row = X_all.iloc[[-1]]
        if last_row.isna().any().any():
            return {
                "available": False,
                "mode": "nan_features",
                "predicted_event": "UNKNOWN",
                "event_confidence_pct": 0.0,
                "event_probabilities": {},
                "excursion_prob_30m_pct": None,
                "excursion_gate_confirmed": False,
                "risk_score": 0.0,
                "feature_snapshot": None,
                "reason": "Unable to compute complete scale-invariant thermal features.",
            }

        feature_snapshot = {k: round(float(v), 5) for k, v in last_row.iloc[0].to_dict().items()}

        bundle = MLModelRegistry.get_incident_bundle()
        if bundle is None or "event_classifier" not in bundle:
            return {
                "available": False,
                "mode": "model_not_loaded",
                "predicted_event": "UNKNOWN",
                "event_confidence_pct": 0.0,
                "event_probabilities": {},
                "excursion_prob_30m_pct": None,
                "excursion_gate_confirmed": False,
                "risk_score": 0.0,
                "feature_snapshot": feature_snapshot,
                "reason": "incident_models.joblib not loaded; run train_incident_classifiers.py.",
            }

        feat_cols = bundle["feature_columns"]
        X_in = last_row[feat_cols]

        ev_clf = bundle["event_classifier"]
        ev_probs_arr = ev_clf.predict_proba(X_in)[0]
        ev_classes = [int(c) for c in ev_clf.classes_]
        prob_map = {
            EVENT_CLASS_NAMES.get(c, str(c)): round(float(p) * 100.0, 2)
            for c, p in zip(ev_classes, ev_probs_arr)
        }
        best_idx = int(np.argmax(ev_probs_arr))
        best_class = EVENT_CLASS_NAMES.get(ev_classes[best_idx], "NORMAL")
        best_conf = round(float(ev_probs_arr[best_idx]) * 100.0, 1)

        exc_prob_pct: Optional[float] = None
        exc_gate_confirmed = False
        exc_clf = bundle.get("excursion_classifier")
        if exc_clf is not None:
            exc_cols = bundle.get("excursion_feature_columns", feat_cols)
            valid_exc = X_all[exc_cols].dropna()
            if len(valid_exc) >= 2:
                pair_probs = exc_clf.predict_proba(valid_exc.iloc[-2:])[:, 1] * 100.0
                exc_prob_pct = round(float(pair_probs[-1]), 1)
                exc_gate_confirmed = bool(pair_probs[-1] >= 25.0 and pair_probs[-2] >= 25.0)
            elif len(valid_exc) == 1:
                exc_prob_pct = round(float(exc_clf.predict_proba(valid_exc)[0, 1]) * 100.0, 1)
                exc_gate_confirmed = bool(exc_prob_pct >= 65.0)

        # Hardware Electrical Sense Fusion (eliminates temp-only POWER_FAULT false positives)
        pn_obj = getattr(current, "power_network", None)
        comp_on = getattr(pn_obj, "external_power_connected", None) if pn_obj is not None else None
        door_is_open = bool(getattr(current, "door_open", False))
        hardware_confirmed = False
        suppressed_false_pf = False
        hardware_sense = "TEMP_ONLY_ML"

        if comp_on is False and not door_is_open:
            # Relay / current sense confirms compressor is OFF while sealed
            if temps[-1] > temps[max(0, len(temps) - 4)] or temps[-1] > (lo + 0.5 * (hi - lo)):
                best_class = "POWER_FAULT"
                best_conf = max(best_conf, 96.5)
                prob_map["POWER_FAULT"] = max(prob_map.get("POWER_FAULT", 0.0), 96.5)
                hardware_confirmed = True
                hardware_sense = "COMPRESSOR_OFF_CONFIRMED"
        elif comp_on is True and best_class == "POWER_FAULT":
            # Electrical sense confirms compressor IS running -> suppress temp-only false alarm
            suppressed_false_pf = True
            best_class = "DOOR_OPEN" if door_is_open else "NORMAL"
            best_conf = round(float(prob_map.get(best_class, 85.0)), 1)
            hardware_sense = "COMPRESSOR_ON_VERIFIED"
        elif door_is_open and best_class == "NORMAL":
            best_class = "DOOR_OPEN"
            best_conf = max(best_conf, 90.0)
            hardware_confirmed = True
            hardware_sense = "DOOR_REED_OPEN"
        elif comp_on is True:
            hardware_sense = "COMPRESSOR_ON_VERIFIED"

        risk_score = 0.0
        if best_class == "POWER_FAULT":
            risk_score = max(85.0 if hardware_confirmed else 75.0, best_conf)
            reason = (
                f"Hardware compressor sense confirmed unit OFF while sealed ({best_conf:.1f}% confidence)."
                if hardware_confirmed
                else f"Supervised classifier detected active power/compressor fault ({best_conf:.1f}% confidence)."
            )
        elif best_class == "DOOR_OPEN":
            risk_score = max(60.0, round(best_conf * 0.85, 1))
            reason = (
                f"Door reed switch OPEN confirmed ({best_conf:.1f}% confidence)."
                if hardware_confirmed
                else f"Supervised classifier detected cargo door/lid opening ({best_conf:.1f}% confidence)."
            )
        elif suppressed_false_pf:
            reason = "Temperature-only POWER_FAULT suppressed: compressor electrical sense confirms unit ON."
        else:
            reason = f"Thermal cycle pattern matches normal compressor operation ({best_conf:.1f}% confidence)."

        if exc_prob_pct is not None and (exc_gate_confirmed or exc_prob_pct >= 65.0):
            risk_score = max(risk_score, min(95.0, round(exc_prob_pct * 1.1, 1)))

        return {
            "available": True,
            "mode": "hardware_fused_ml" if (hardware_confirmed or suppressed_false_pf) else "supervised_ml",
            "predicted_event": best_class,
            "event_confidence_pct": best_conf,
            "event_probabilities": prob_map,
            "excursion_prob_30m_pct": exc_prob_pct,
            "excursion_gate_confirmed": exc_gate_confirmed,
            "risk_score": round(risk_score, 1),
            "hardware_sense": hardware_sense,
            "hardware_confirmed": hardware_confirmed,
            "suppressed_false_power_fault": suppressed_false_pf,
            "feature_snapshot": feature_snapshot,
            "reason": reason,
        }
