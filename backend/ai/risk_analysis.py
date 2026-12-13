"""
AI Model #3: Cold-Chain Tamper / Theft Detection.

Phase 1 Fixes:
  - Fixed NameError on `tamper_open` inside `_build_response`
  - Guarded `temperature_ai is None`
  - Closed 2.0-5.0 km/h speed gap and aligned `_secure_response` fields
"""

from __future__ import annotations

from typing import List, Optional

from ..models import (
    RawTelemetryPacket,
    AIPredictiveTemperature,
    AITamperFusion,
)


class TamperRiskModel:
    """Explainable tamper and theft-risk detection."""

    STATIONARY_SPEED_KMH = 2.0
    MOVING_SPEED_KMH = 5.0
    TEMPERATURE_RISE_RATE = 0.05
    GPS_ANOMALY_SCORE = 20
    MAX_SCORE = 100

    @classmethod
    def detect(
        cls,
        current: RawTelemetryPacket,
        temperature_ai: Optional[AIPredictiveTemperature] = None,
        gps_ai=None,
    ) -> AITamperFusion:

        score = 0.0
        signals: List[str] = []

        speed = 0.0
        if current.gps is not None and current.gps.speed_kmh is not None:
            speed = float(current.gps.speed_kmh)

        is_stationary = speed < cls.STATIONARY_SPEED_KMH
        is_moving = speed >= cls.MOVING_SPEED_KMH

        tamper_open = current.tamper_switch_closed is False
        gps_anomaly = bool(
            gps_ai is not None
            and getattr(gps_ai, "kinematic_anomaly_detected", False)
        )

        # CASE 1: TAMPER SWITCH CLOSED (OR UNREPORTED)
        if not tamper_open:
            if gps_anomaly:
                score += cls.GPS_ANOMALY_SCORE
                signals.append("GPS kinematic anomaly detected.")

            if score == 0:
                return cls._secure_response()

            return cls._build_response(
                score=score,
                signals=signals,
                tamper_open=False,
            )

        # CASE 2: TAMPER SWITCH OPEN
        score += 60
        signals.append("Tamper switch is open.")

        # CASE 3/4: MOVEMENT CONTEXT
        if is_moving:
            score += 20
            signals.append("Tamper switch opened while vehicle is moving.")
        elif is_stationary:
            score += 15
            signals.append("Tamper switch opened while vehicle is stationary.")
        else:
            score += 15
            signals.append("Tamper switch opened during low-speed vehicle movement.")

        # CASE 5: TAMPER + TEMPERATURE RISE
        temp_rate = (
            getattr(temperature_ai, "rate_of_change_c_per_min", None)
            if temperature_ai is not None
            else None
        )
        if temp_rate is not None and float(temp_rate) > cls.TEMPERATURE_RISE_RATE:
            score += 15
            signals.append("Cargo temperature is increasing while tamper switch is open.")

        # CASE 6: TAMPER + GPS ANOMALY
        if gps_anomaly:
            score += 15
            signals.append("GPS anomaly detected while tamper switch is open.")

        score = min(score, cls.MAX_SCORE)

        return cls._build_response(
            score=score,
            signals=signals,
            tamper_open=True,
        )

    @staticmethod
    def _secure_response() -> AITamperFusion:
        return AITamperFusion(
            is_tampered=False,
            tamper_score=0.0,
            tamper_score_pct=0.0,
            threat_level="SECURE",
            contributing_signals=["Tamper switch is closed."],
            recommended_action="No security action required. Continue normal monitoring.",
        )

    @classmethod
    def _build_response(
        cls,
        score: float,
        signals: List[str],
        tamper_open: bool,
    ) -> AITamperFusion:
        if score >= 85:
            threat_level = "CRITICAL_THEFT_BREACH"
            action = (
                "CRITICAL: Investigate cargo compartment immediately. "
                "Verify vehicle location and contact the operator."
            )
        elif score >= 65:
            threat_level = "HIGH_TAMPER_RISK"
            action = (
                "High tamper risk detected. "
                "Verify cargo compartment and device installation."
            )
        elif score >= 40:
            threat_level = "SUSPICIOUS_ACTIVITY"
            action = "Suspicious activity detected. Monitor vehicle and cargo status."
        else:
            threat_level = "SECURE"
            action = "No immediate security action required."

        rounded = round(float(score), 1)
        return AITamperFusion(
            is_tampered=tamper_open,
            tamper_score=rounded,
            tamper_score_pct=rounded,
            threat_level=threat_level,
            contributing_signals=signals,
            recommended_action=action,
        )


RiskAnalysisModel = TamperRiskModel
TamperRiskModel.fuse_tamper_signals = TamperRiskModel.detect
