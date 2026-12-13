"""
Phase 2 MLOps: Closed-Loop Prediction Logging, Actuals Backfill & Operator Feedback Store.

Uses SQLite by default (zero external dependencies; configurable via TRACX_MLOPS_DB_PATH)
with standard ANSI SQL tables that map 1-to-1 to PostgreSQL in production.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import sqlite3
import threading
from typing import Any, Dict, List, Optional
import uuid


VALID_FEEDBACK_LABELS = {
    "NORMAL",
    "TRUE_ALERT",
    "FALSE_ALARM",
    "CONFIRMED_DOOR_OPEN",
    "CONFIRMED_POWER_FAULT",
    "CONFIRMED_EXCURSION",
    "CONFIRMED_SPOILAGE",
    "CONFIRMED_TAMPER",
    "CONFIRMED_GPS_ANOMALY",
}


class PredictionFeedbackStore:
    """Thread-safe SQLite store for prediction logs, actuals backfill, feedback & audit trail."""

    DEFAULT_DB_PATH = os.environ.get(
        "TRACX_MLOPS_DB_PATH",
        str(Path(__file__).resolve().parent.parent / "ml" / "tracx_mlops.db"),
    )
    _lock = threading.Lock()
    _initialized_paths: set[str] = set()

    @classmethod
    def _db_path(cls, db_path: Optional[str] = None) -> str:
        return str(Path(db_path or cls.DEFAULT_DB_PATH))

    @classmethod
    def _connect(cls, db_path: Optional[str] = None) -> sqlite3.Connection:
        path = cls._db_path(db_path)
        conn = sqlite3.connect(path, timeout=10.0)
        conn.row_factory = sqlite3.Row
        if path not in cls._initialized_paths:
            cls._init_schema(conn)
            cls._initialized_paths.add(path)
        return conn

    @staticmethod
    def _init_schema(conn: sqlite3.Connection) -> None:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS prediction_logs (
                prediction_id TEXT PRIMARY KEY,
                device_id TEXT NOT NULL,
                timestamp_utc TEXT NOT NULL,
                model_version TEXT,
                current_temp_c REAL,
                target_min_c REAL,
                target_max_c REAL,
                predicted_temp_15m_c REAL,
                predicted_temp_30m_c REAL,
                predicted_temp_60m_c REAL,
                excursion_risk_pct REAL,
                incident_class TEXT,
                incident_prob REAL,
                excursion_prob_30m_pct REAL,
                air_event_type TEXT,
                overall_risk_score REAL,
                feature_snapshot_json TEXT,
                actual_temp_15m_c REAL,
                actual_temp_30m_c REAL,
                actual_temp_60m_c REAL,
                actual_excursion_30m INTEGER,
                created_at_utc TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_pred_device_ts
                ON prediction_logs (device_id, timestamp_utc);

            CREATE TABLE IF NOT EXISTS operator_feedback (
                feedback_id TEXT PRIMARY KEY,
                prediction_id TEXT NOT NULL,
                device_id TEXT NOT NULL,
                label TEXT NOT NULL,
                operator_id TEXT,
                notes TEXT,
                created_at_utc TEXT NOT NULL,
                FOREIGN KEY (prediction_id) REFERENCES prediction_logs(prediction_id)
            );

            CREATE INDEX IF NOT EXISTS idx_feedback_pred
                ON operator_feedback (prediction_id);

            CREATE TABLE IF NOT EXISTS model_registry_audit (
                run_id TEXT PRIMARY KEY,
                bundle_name TEXT NOT NULL,
                promoted INTEGER NOT NULL,
                artifact_path TEXT,
                backup_path TEXT,
                candidate_metrics_json TEXT,
                reason TEXT,
                created_at_utc TEXT NOT NULL
            );
            """
        )
        conn.commit()

    @classmethod
    def reset_cache(cls) -> None:
        with cls._lock:
            cls._initialized_paths.clear()

    @classmethod
    def log_prediction(
        cls,
        *,
        device_id: str,
        timestamp_utc: datetime,
        model_version: str,
        current_temp_c: Optional[float] = None,
        target_min_c: Optional[float] = None,
        target_max_c: Optional[float] = None,
        predicted_temp_15m_c: Optional[float] = None,
        predicted_temp_30m_c: Optional[float] = None,
        predicted_temp_60m_c: Optional[float] = None,
        excursion_risk_pct: Optional[float] = None,
        incident_class: Optional[str] = None,
        incident_prob: Optional[float] = None,
        excursion_prob_30m_pct: Optional[float] = None,
        air_event_type: Optional[str] = None,
        overall_risk_score: Optional[float] = None,
        feature_snapshot: Optional[Dict[str, Any]] = None,
        db_path: Optional[str] = None,
    ) -> str:
        prediction_id = str(uuid.uuid4())
        now_iso = datetime.now(timezone.utc).isoformat()
        ts_iso = (
            timestamp_utc.replace(tzinfo=timezone.utc).isoformat()
            if timestamp_utc.tzinfo is None
            else timestamp_utc.astimezone(timezone.utc).isoformat()
        )

        with cls._lock:
            conn = cls._connect(db_path)
            try:
                conn.execute(
                    """
                    INSERT INTO prediction_logs (
                        prediction_id, device_id, timestamp_utc, model_version,
                        current_temp_c, target_min_c, target_max_c,
                        predicted_temp_15m_c, predicted_temp_30m_c, predicted_temp_60m_c,
                        excursion_risk_pct, incident_class, incident_prob,
                        excursion_prob_30m_pct, air_event_type, overall_risk_score,
                        feature_snapshot_json, created_at_utc
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        prediction_id,
                        device_id,
                        ts_iso,
                        model_version,
                        current_temp_c,
                        target_min_c,
                        target_max_c,
                        predicted_temp_15m_c,
                        predicted_temp_30m_c,
                        predicted_temp_60m_c,
                        excursion_risk_pct,
                        incident_class,
                        incident_prob,
                        excursion_prob_30m_pct,
                        air_event_type,
                        overall_risk_score,
                        json.dumps(feature_snapshot) if feature_snapshot is not None else None,
                        now_iso,
                    ),
                )
                conn.commit()
            finally:
                conn.close()

        return prediction_id

    @classmethod
    def backfill_actuals(
        cls,
        *,
        device_id: str,
        timestamp_utc: datetime,
        actual_temp_c: float,
        tolerance_min: float = 3.0,
        db_path: Optional[str] = None,
    ) -> int:
        """
        Matches an incoming real temperature observation back to prior predictions
        made ~15m, ~30m, and ~60m earlier (+/- tolerance_min) to record realized MAE.
        """
        ts = (
            timestamp_utc.replace(tzinfo=timezone.utc)
            if timestamp_utc.tzinfo is None
            else timestamp_utc.astimezone(timezone.utc)
        )
        updated = 0
        horizons = [
            (15, "actual_temp_15m_c"),
            (30, "actual_temp_30m_c"),
            (60, "actual_temp_60m_c"),
        ]

        with cls._lock:
            conn = cls._connect(db_path)
            try:
                for mins, col in horizons:
                    lo_ts = (ts - timedelta(minutes=mins + tolerance_min)).isoformat()
                    hi_ts = (ts - timedelta(minutes=max(0.0, mins - tolerance_min))).isoformat()
                    cur = conn.execute(
                        f"""
                        SELECT prediction_id, target_min_c, target_max_c
                        FROM prediction_logs
                        WHERE device_id = ?
                          AND {col} IS NULL
                          AND timestamp_utc BETWEEN ? AND ?
                        """,
                        (device_id, lo_ts, hi_ts),
                    )
                    rows = cur.fetchall()
                    for row in rows:
                        if mins == 30:
                            tmin = row["target_min_c"]
                            tmax = row["target_max_c"]
                            exc = (
                                int(actual_temp_c < tmin or actual_temp_c > tmax)
                                if tmin is not None and tmax is not None
                                else None
                            )
                            conn.execute(
                                f"UPDATE prediction_logs SET {col} = ?, actual_excursion_30m = ? WHERE prediction_id = ?",
                                (actual_temp_c, exc, row["prediction_id"]),
                            )
                        else:
                            conn.execute(
                                f"UPDATE prediction_logs SET {col} = ? WHERE prediction_id = ?",
                                (actual_temp_c, row["prediction_id"]),
                            )
                        updated += 1
                conn.commit()
            finally:
                conn.close()

        return updated

    @classmethod
    def record_feedback(
        cls,
        *,
        prediction_id: str,
        label: str,
        operator_id: Optional[str] = None,
        notes: Optional[str] = None,
        db_path: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Record an operator ground-truth label tied to a logged prediction."""
        norm_label = label.strip().upper()
        if norm_label not in VALID_FEEDBACK_LABELS:
            raise ValueError(
                f"Invalid feedback label '{label}'. Allowed: {sorted(VALID_FEEDBACK_LABELS)}"
            )

        feedback_id = str(uuid.uuid4())
        now_iso = datetime.now(timezone.utc).isoformat()

        with cls._lock:
            conn = cls._connect(db_path)
            try:
                row = conn.execute(
                    "SELECT device_id FROM prediction_logs WHERE prediction_id = ?",
                    (prediction_id,),
                ).fetchone()
                if row is None:
                    raise KeyError(f"prediction_id '{prediction_id}' not found")
                device_id = row["device_id"]

                conn.execute(
                    """
                    INSERT INTO operator_feedback (
                        feedback_id, prediction_id, device_id, label,
                        operator_id, notes, created_at_utc
                    ) VALUES (?, ?, ?, ?, ?, ?, ?)
                    """,
                    (feedback_id, prediction_id, device_id, norm_label, operator_id, notes, now_iso),
                )
                conn.commit()
            finally:
                conn.close()

        return {
            "feedback_id": feedback_id,
            "prediction_id": prediction_id,
            "device_id": device_id,
            "label": norm_label,
            "recorded_at_utc": now_iso,
        }

    @classmethod
    def get_live_accuracy_stats(
        cls,
        days: int = 7,
        db_path: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Compute realized MAE vs. persistence MAE and false-alarm rate from logged data."""
        cutoff = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()
        with cls._lock:
            conn = cls._connect(db_path)
            try:
                rows = conn.execute(
                    """
                    SELECT current_temp_c, predicted_temp_15m_c, predicted_temp_30m_c,
                           predicted_temp_60m_c, actual_temp_15m_c, actual_temp_30m_c,
                           actual_temp_60m_c
                    FROM prediction_logs
                    WHERE timestamp_utc >= ?
                    """,
                    (cutoff,),
                ).fetchall()

                fb_rows = conn.execute(
                    """
                    SELECT label, COUNT(*) as cnt
                    FROM operator_feedback
                    WHERE created_at_utc >= ?
                    GROUP BY label
                    """,
                    (cutoff,),
                ).fetchall()
            finally:
                conn.close()

        stats: Dict[str, Any] = {"window_days": days, "total_predictions": len(rows), "horizons": {}}
        for mins, p_col, a_col in [
            (15, "predicted_temp_15m_c", "actual_temp_15m_c"),
            (30, "predicted_temp_30m_c", "actual_temp_30m_c"),
            (60, "predicted_temp_60m_c", "actual_temp_60m_c"),
        ]:
            pairs = [
                (r["current_temp_c"], r[p_col], r[a_col])
                for r in rows
                if r["current_temp_c"] is not None and r[p_col] is not None and r[a_col] is not None
            ]
            if pairs:
                ml_mae = sum(abs(p - a) for _, p, a in pairs) / len(pairs)
                base_mae = sum(abs(c - a) for c, _, a in pairs) / len(pairs)
                gain = ((base_mae - ml_mae) / base_mae * 100.0) if base_mae > 1e-6 else 0.0
                stats["horizons"][f"{mins}m"] = {
                    "samples": len(pairs),
                    "ml_mae": round(ml_mae, 3),
                    "persistence_mae": round(base_mae, 3),
                    "gain_vs_persistence_pct": round(gain, 2),
                }

        fb_counts = {r["label"]: r["cnt"] for r in fb_rows}
        total_fb = sum(fb_counts.values())
        false_alarms = fb_counts.get("FALSE_ALARM", 0)
        stats["feedback_counts"] = fb_counts
        stats["false_alarm_rate_pct"] = round((false_alarms / total_fb * 100.0), 1) if total_fb else None
        return stats

    @classmethod
    def export_labeled_incident_rows(
        cls,
        db_path: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        """
        Export operator-confirmed incident snapshots for Phase 2 supervised retraining.
        Maps feedback labels -> 0 (NORMAL), 1 (DOOR_OPEN), 2 (POWER_FAULT).
        """
        label_map = {
            "NORMAL": 0,
            "FALSE_ALARM": 0,
            "CONFIRMED_DOOR_OPEN": 1,
            "CONFIRMED_POWER_FAULT": 2,
        }
        with cls._lock:
            conn = cls._connect(db_path)
            try:
                rows = conn.execute(
                    """
                    SELECT p.feature_snapshot_json, f.label, p.actual_excursion_30m
                    FROM operator_feedback f
                    JOIN prediction_logs p ON p.prediction_id = f.prediction_id
                    WHERE p.feature_snapshot_json IS NOT NULL
                    ORDER BY f.created_at_utc ASC
                    """
                ).fetchall()
            finally:
                conn.close()

        exported: List[Dict[str, Any]] = []
        for r in rows:
            if r["label"] not in label_map:
                continue
            try:
                feats = json.loads(r["feature_snapshot_json"])
            except Exception:
                continue
            feats["y_event"] = label_map[r["label"]]
            if r["actual_excursion_30m"] is not None:
                feats["y_exc_30m"] = int(r["actual_excursion_30m"])
            exported.append(feats)
        return exported

    @classmethod
    def log_retrain_audit(
        cls,
        *,
        bundle_name: str,
        promoted: bool,
        artifact_path: str,
        backup_path: Optional[str],
        candidate_metrics: Dict[str, Any],
        reason: str,
        db_path: Optional[str] = None,
    ) -> str:
        run_id = str(uuid.uuid4())
        now_iso = datetime.now(timezone.utc).isoformat()
        with cls._lock:
            conn = cls._connect(db_path)
            try:
                conn.execute(
                    """
                    INSERT INTO model_registry_audit (
                        run_id, bundle_name, promoted, artifact_path,
                        backup_path, candidate_metrics_json, reason, created_at_utc
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        run_id,
                        bundle_name,
                        1 if promoted else 0,
                        artifact_path,
                        backup_path,
                        json.dumps(candidate_metrics),
                        reason,
                        now_iso,
                    ),
                )
                conn.commit()
            finally:
                conn.close()
        return run_id
