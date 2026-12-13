"""
Central AI orchestration layer for TracX (Phase 2: Closed-Loop MLOps + Supervised Classifiers).

Flow:
    Telemetry -> Sorted/Filtered History
      -> Temperature Prediction (Hybrid ML + OLS)
      -> Supervised Incident & Excursion Classifier (DOOR_OPEN / POWER_FAULT / 30m Risk)
      -> Multi-Sensor Air Quality & Spoilage Intelligence (Temp + CO2 + VOC + PM2.5)
      -> GPS Anomaly Detection
      -> Tamper Detection
      -> Device Health
      -> Risk Fusion
      -> Recommendations
      -> Closed-Loop Prediction Logging, Actuals Backfill & Online Drift Check
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Dict, Optional

from ..schemas.telemetry import RawTelemetryPacket
from ..storage import store

from ._utils import sort_and_filter_history, to_utc
from .temperature_prediction import TemperaturePredictor
from .incident_classifier import IncidentClassifier
from .air_quality import AirQualityIntelligence
from .anomaly_detection import GPSAnomalyDetector
from .risk_analysis import TamperRiskModel
from .health_score import HealthScoreModel
from .risk_fusion import AIRiskFusion
from .recommendations import AIRecommendations, DriverBehaviorModel, OperatorRecommendations
from .feedback_store import PredictionFeedbackStore
from .drift_monitor import DriftMonitor
from .ml_registry import MLModelRegistry


class AIEngine:
    """Central AI orchestration layer for TracX (Phase 2)."""

    ENABLE_PREDICTION_LOGGING = True

    @classmethod
    def evaluate(
        cls,
        packet: RawTelemetryPacket,
        log_prediction: Optional[bool] = None,
        mlops_db_path: Optional[str] = None,
        history_override: Optional[list] = None,
    ) -> Dict[str, Any]:
        device_id = packet.device_id
        errors: Dict[str, str] = {}
        should_log = cls.ENABLE_PREDICTION_LOGGING if log_prediction is None else log_prediction

        # 1. LOAD & NORMALIZE TELEMETRY HISTORY
        if history_override is not None:
            raw_history = list(history_override)
        else:
            history_items = store.get_history(device_id, limit=60)
            raw_history = [
                item.raw_telemetry
                for item in history_items
                if getattr(item, "raw_telemetry", None) is not None
            ]
        previous_packets = sort_and_filter_history(packet, raw_history)

        # 2. TEMPERATURE AI (Hybrid ML + OLS)
        try:
            temp_ai = TemperaturePredictor.predict(packet, previous_packets)
        except Exception as exc:
            temp_ai = None
            errors["temperature"] = str(exc)

        # 3. PHASE 2 SUPERVISED INCIDENT CLASSIFIER (DOOR_OPEN / POWER_FAULT / 30m Excursion Prob)
        try:
            incident_ai = IncidentClassifier.classify(packet, previous_packets)
        except Exception as exc:
            incident_ai = None
            errors["incident_classifier"] = str(exc)

        if (
            temp_ai is not None
            and incident_ai is not None
            and incident_ai.get("available")
            and float(incident_ai.get("risk_score", 0.0) or 0.0) > float(temp_ai.excursion_risk_pct or 0.0)
        ):
            temp_ai.excursion_risk_pct = round(float(incident_ai["risk_score"]), 1)

        # 4. MULTI-SENSOR AIR QUALITY & SPOILAGE AI
        try:
            air_quality_ai = AirQualityIntelligence.evaluate(packet, previous_packets)
        except Exception as exc:
            air_quality_ai = None
            errors["air_quality"] = str(exc)

        # 5. GPS AI
        try:
            gps_ai = GPSAnomalyDetector.detect(packet, previous_packets)
        except Exception as exc:
            gps_ai = None
            errors["gps"] = str(exc)

        # 6. TAMPER AI
        try:
            tamper_ai = TamperRiskModel.detect(
                current=packet,
                temperature_ai=temp_ai,
                gps_ai=gps_ai,
            )
        except Exception as exc:
            tamper_ai = None
            errors["tamper"] = str(exc)

        # 7. DEVICE HEALTH AI
        try:
            health_ai = HealthScoreModel.predict_device_health(
                current=packet,
                history=previous_packets,
            )
        except Exception as exc:
            health_ai = None
            errors["health"] = str(exc)

        # 8. RISK FUSION
        try:
            risk_fusion = AIRiskFusion.calculate(
                temperature_ai=temp_ai,
                gps_ai=gps_ai,
                tamper_ai=tamper_ai,
                health_ai=health_ai,
                air_quality_ai=air_quality_ai,
            )
        except Exception as exc:
            risk_fusion = {
                "overall_risk_score": 0.0,
                "risk_level": "UNKNOWN",
                "primary_risk": "AI_ERROR",
                "recommended_action": "AI analysis unavailable",
                "risk_sources": {},
            }
            errors["risk_fusion"] = str(exc)

        # 9. AI RECOMMENDATIONS
        try:
            recommendations = AIRecommendations.generate(
                temperature_ai=temp_ai,
                gps_ai=gps_ai,
                tamper_ai=tamper_ai,
                health_ai=health_ai,
                risk_fusion=risk_fusion,
                air_quality_ai=air_quality_ai,
            )
            if (
                incident_ai
                and incident_ai.get("available")
                and incident_ai.get("predicted_event") in ("DOOR_OPEN", "POWER_FAULT")
            ):
                ev = incident_ai["predicted_event"]
                recommendations.insert(0, {
                    "type": "INCIDENT_CLASSIFIER",
                    "priority": "CRITICAL" if ev == "POWER_FAULT" else "HIGH",
                    "title": f"Supervised AI detected {ev.replace('_', ' ').title()}",
                    "message": incident_ai.get("reason", ""),
                    "action": (
                        "Inspect compressor power supply and backup cooling immediately."
                        if ev == "POWER_FAULT"
                        else "Verify cargo door/lid latch is securely closed."
                    ),
                    "risk_score": incident_ai.get("risk_score", 0.0),
                })
        except Exception as exc:
            recommendations = [{
                "type": "SYSTEM",
                "priority": "HIGH",
                "title": "AI recommendation unavailable",
                "message": str(exc),
                "action": "Review AI service logs",
            }]
            errors["recommendations"] = str(exc)

        # 10. DRIVER BEHAVIOR & OPERATOR RECOMMENDATIONS
        try:
            driver_ai = DriverBehaviorModel.classify_driver_behavior(
                packet, previous_packets
            ).model_dump()
        except Exception as exc:
            driver_ai = None
            errors["driver_behavior"] = str(exc)

        try:
            op_recs = OperatorRecommendations.generate_recommendations(
                packet, temp_ai, air_quality_ai
            )
        except Exception as exc:
            op_recs = []
            errors["operator_recommendations"] = str(exc)

        # 11. PHASE 2 MLOPS: ONLINE DRIFT CHECK, ACTUALS BACKFILL & PREDICTION LOGGING
        drift_info: Dict[str, Any] = {"status": "NO_REFERENCE", "drifted_features": [], "max_z_score": 0.0}
        prediction_id: Optional[str] = None
        backfilled_count = 0

        inc_bundle = MLModelRegistry.get_incident_bundle()
        ref_stats = inc_bundle.get("reference_stats") if inc_bundle else None
        feat_snap = incident_ai.get("feature_snapshot") if incident_ai else None
        if feat_snap and ref_stats:
            drift_info = DriftMonitor.check_point_drift(feat_snap, ref_stats)

        model_version_str = (
            "temperature-v3.0-hybrid,incident-v2.0-ml,air-v1.0-hybrid,"
            "gps-v2.1,tamper-v1.3,health-v2.1,risk-v2.1"
        )

        if should_log:
            try:
                pkt_ts = to_utc(getattr(packet, "timestamp", None)) or datetime.now(timezone.utc)
                curr_t = temp_ai.current_temp_c if temp_ai is not None else None
                if curr_t is not None:
                    backfilled_count = PredictionFeedbackStore.backfill_actuals(
                        device_id=device_id,
                        timestamp_utc=pkt_ts,
                        actual_temp_c=curr_t,
                        db_path=mlops_db_path,
                    )

                t_min = packet.temperature.target_min_c if packet.temperature else None
                t_max = packet.temperature.target_max_c if packet.temperature else None
                prediction_id = PredictionFeedbackStore.log_prediction(
                    device_id=device_id,
                    timestamp_utc=pkt_ts,
                    model_version=model_version_str,
                    current_temp_c=curr_t,
                    target_min_c=t_min,
                    target_max_c=t_max,
                    predicted_temp_15m_c=temp_ai.predicted_temp_15m_c if temp_ai else None,
                    predicted_temp_30m_c=temp_ai.predicted_temp_30m_c if temp_ai else None,
                    predicted_temp_60m_c=temp_ai.predicted_temp_60m_c if temp_ai else None,
                    excursion_risk_pct=temp_ai.excursion_risk_pct if temp_ai else None,
                    incident_class=incident_ai.get("predicted_event") if incident_ai else None,
                    incident_prob=incident_ai.get("event_confidence_pct") if incident_ai else None,
                    excursion_prob_30m_pct=incident_ai.get("excursion_prob_30m_pct") if incident_ai else None,
                    air_event_type=air_quality_ai.get("event_type") if air_quality_ai else None,
                    overall_risk_score=risk_fusion.get("overall_risk_score"),
                    feature_snapshot=feat_snap,
                    db_path=mlops_db_path,
                )
            except Exception as exc:
                errors["mlops_logging"] = str(exc)

        public_incident_ai = (
            {k: v for k, v in incident_ai.items() if k != "feature_snapshot"}
            if incident_ai is not None
            else None
        )

        tamper_data = tamper_ai.model_dump() if tamper_ai is not None else None
        now_iso = datetime.now(timezone.utc).isoformat()

        result: Dict[str, Any] = {
            "prediction_id": prediction_id,
            "device_id": device_id,
            "temperature_prediction": temp_ai.model_dump() if temp_ai is not None else None,
            "incident_classification": public_incident_ai,
            "air_quality_intelligence": air_quality_ai,
            "gps_intelligence": gps_ai.model_dump() if gps_ai is not None else None,
            "tamper_analysis": tamper_data,
            "tamper_fusion": tamper_data,
            "device_health": health_ai.model_dump() if health_ai is not None else None,
            "risk_fusion": risk_fusion,
            "recommendations": recommendations,
            "ai_recommendations": recommendations,
            "operator_recommendations": op_recs,
            "driver_behavior": driver_ai,
            "history_samples_used": len(previous_packets),
            "ml_ops": {
                "prediction_id": prediction_id,
                "actuals_backfilled": backfilled_count,
                "drift": drift_info,
            },
            "model_version": model_version_str,
            "generated_at": now_iso,
            "ai_metadata": {
                "model_version": "tracx-ai-v4.0-phase2",
                "model_versions": {
                    "temperature": "temperature-v3.0-hybrid",
                    "incident_classifier": "incident-v2.0-ml",
                    "air_quality": "air-v1.0-hybrid",
                    "gps": "gps-v2.1",
                    "tamper": "tamper-v1.3",
                    "driver_behavior": "driver-imu-v2.1",
                    "device_health": "health-v2.1",
                    "risk_fusion": "risk-fusion-v2.1",
                },
                "generated_at": now_iso,
            },
            "ai_status": "PARTIAL" if errors else "COMPLETED",
        }

        if errors:
            result["errors"] = errors

        return result

    @classmethod
    def record_feedback(
        cls,
        prediction_id: str,
        label: str,
        operator_id: Optional[str] = None,
        notes: Optional[str] = None,
        mlops_db_path: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Expose operator feedback labeling directly on AIEngine for REST API routes."""
        return PredictionFeedbackStore.record_feedback(
            prediction_id=prediction_id,
            label=label,
            operator_id=operator_id,
            notes=notes,
            db_path=mlops_db_path,
        )

    @classmethod
    def get_mlops_health(
        cls,
        days: int = 7,
        mlops_db_path: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Return live accuracy metrics, false-alarm rate, and model load status."""
        return {
            "live_accuracy": PredictionFeedbackStore.get_live_accuracy_stats(
                days=days, db_path=mlops_db_path
            ),
            "loaded_bundles": {
                "env_bundle": MLModelRegistry.get_env_bundle() is not None,
                "cold_box_bundle": MLModelRegistry.get_cold_box_bundle() is not None,
                "incident_bundle": MLModelRegistry.get_incident_bundle() is not None,
            },
        }
