"""
AI Recommendations & IMU Driver Behavior Module.

Phase 1 Fixes & Upgrades:
  - Fixed TypeError crash when `lte_csq_rssi` is None in OperatorRecommendations
  - Removed hardcoded `NODE-001` and `2.0°C - 8.0°C` strings
  - Fixed Cooling vs Warming wording during freeze breaches
  - Added multi-sensor Air Quality / Spoilage recommendations
  - Normalized timestamps to UTC in DriverBehaviorModel
"""

from __future__ import annotations

import math
from typing import Any, Dict, List, Optional

from ..schemas.telemetry import RawTelemetryPacket
from ..schemas.ai import AIDriverBehavior, AIPredictiveTemperature
from ._utils import to_utc


class AIRecommendations:
    """Structured cross-model AI prescriptive recommendations generator."""

    @classmethod
    def generate(
        cls,
        temperature_ai=None,
        gps_ai=None,
        tamper_ai=None,
        health_ai=None,
        risk_fusion: Optional[Dict[str, Any]] = None,
        air_quality_ai: Optional[Dict[str, Any]] = None,
    ) -> List[Dict[str, Any]]:

        recommendations: List[Dict[str, Any]] = []

        # 1. TEMPERATURE
        if temperature_ai is not None:
            risk_pct = float(getattr(temperature_ai, "excursion_risk_pct", 0) or 0)
            predicted_15m = getattr(temperature_ai, "predicted_temp_15m_c", None)
            predicted_30m = getattr(temperature_ai, "predicted_temp_30m_c", None)

            if risk_pct >= 80:
                recommendations.append({
                    "type": "TEMPERATURE",
                    "priority": "CRITICAL",
                    "title": "Temperature excursion predicted",
                    "message": "Cargo temperature is likely to breach the configured safe range.",
                    "action": "Inspect refrigeration system immediately.",
                    "risk_score": risk_pct,
                    "predicted_temp_15m_c": predicted_15m,
                    "predicted_temp_30m_c": predicted_30m,
                })
            elif risk_pct >= 60:
                recommendations.append({
                    "type": "TEMPERATURE",
                    "priority": "HIGH",
                    "title": "Temperature trend requires attention",
                    "message": "Temperature is trending toward the configured safety limit.",
                    "action": "Monitor cargo temperature and refrigeration.",
                    "risk_score": risk_pct,
                    "predicted_temp_15m_c": predicted_15m,
                    "predicted_temp_30m_c": predicted_30m,
                })
            elif risk_pct >= 35:
                recommendations.append({
                    "type": "TEMPERATURE",
                    "priority": "MEDIUM",
                    "title": "Temperature trend detected",
                    "message": "Temperature movement requires monitoring.",
                    "action": "Continue monitoring the temperature trend.",
                    "risk_score": risk_pct,
                    "predicted_temp_15m_c": predicted_15m,
                    "predicted_temp_30m_c": predicted_30m,
                })

        # 2. AIR QUALITY / SPOILAGE (Temp + CO2 + VOC + PM2.5)
        if air_quality_ai and air_quality_ai.get("available"):
            air_score = float(air_quality_ai.get("risk_score", 0) or 0)
            event_type = air_quality_ai.get("event_type", "OPTIMAL")
            if air_score >= 35:
                priority = (
                    "CRITICAL" if air_score >= 80
                    else "HIGH" if air_score >= 60
                    else "MEDIUM"
                )
                recommendations.append({
                    "type": "AIR_QUALITY",
                    "priority": priority,
                    "title": f"Air quality alert: {event_type.replace('_', ' ').title()}",
                    "message": air_quality_ai.get("reason", "Environmental anomaly detected."),
                    "action": air_quality_ai.get("recommended_action", "Inspect cargo environment."),
                    "risk_score": air_score,
                })

        # 3. GPS
        if gps_ai is not None:
            anomaly = bool(
                getattr(
                    gps_ai,
                    "anomaly_detected",
                    getattr(gps_ai, "kinematic_anomaly_detected", False),
                )
            )
            if anomaly:
                recommendations.append({
                    "type": "GPS",
                    "priority": "HIGH",
                    "title": "GPS anomaly detected",
                    "message": "The reported GPS movement is inconsistent with recent telemetry.",
                    "action": "Verify GPS signal and device location.",
                })

        # 4. TAMPER
        if tamper_ai is not None:
            tamper_score = float(
                getattr(
                    tamper_ai,
                    "tamper_risk_score",
                    getattr(tamper_ai, "tamper_score", 0),
                ) or 0
            )
            if tamper_score >= 80:
                recommendations.append({
                    "type": "TAMPER",
                    "priority": "CRITICAL",
                    "title": "Critical tamper risk",
                    "message": "Suspicious physical access to the cold-storage device may have occurred.",
                    "action": "Inspect the container and tamper switch immediately.",
                    "risk_score": tamper_score,
                })
            elif tamper_score >= 60:
                recommendations.append({
                    "type": "TAMPER",
                    "priority": "HIGH",
                    "title": "Tamper activity detected",
                    "message": "The device has detected suspicious tamper-related activity.",
                    "action": "Verify container security.",
                    "risk_score": tamper_score,
                })

        # 5. DEVICE HEALTH
        if health_ai is not None:
            health_score = float(
                getattr(
                    health_ai,
                    "health_score_100",
                    getattr(health_ai, "overall_health_score_pct", 100),
                ) or 100
            )
            if health_score < 40:
                recommendations.append({
                    "type": "DEVICE_HEALTH",
                    "priority": "CRITICAL",
                    "title": "Device health is critical",
                    "message": "Multiple device health indicators require immediate attention.",
                    "action": "Inspect device connectivity and sensors.",
                    "health_score": health_score,
                })
            elif health_score < 60:
                recommendations.append({
                    "type": "DEVICE_HEALTH",
                    "priority": "HIGH",
                    "title": "Device health degraded",
                    "message": "One or more device health indicators are outside the normal range.",
                    "action": "Check device connectivity and sensors.",
                    "health_score": health_score,
                })
            elif health_score < 75:
                recommendations.append({
                    "type": "DEVICE_HEALTH",
                    "priority": "MEDIUM",
                    "title": "Device health requires monitoring",
                    "message": "Device health has declined from the normal operating range.",
                    "action": "Monitor the device and inspect during the next maintenance cycle.",
                    "health_score": health_score,
                })

        # 6. OVERALL RISK FUSION
        if risk_fusion:
            overall_score = float(risk_fusion.get("overall_risk_score", 0) or 0)
            risk_level = str(risk_fusion.get("risk_level", "LOW")).upper()
            primary_risk = str(risk_fusion.get("primary_risk", "NONE"))
            if risk_level == "CRITICAL":
                recommendations.append({
                    "type": "OVERALL_RISK",
                    "priority": "CRITICAL",
                    "title": "Critical AI risk",
                    "message": f"AI detected critical risk related to {primary_risk.replace('_', ' ').lower()}.",
                    "action": risk_fusion.get("recommended_action", "Immediate inspection required."),
                    "risk_score": overall_score,
                })

        # Deduplicate & priority sort
        unique = {}
        for rec in recommendations:
            unique[(rec.get("type"), rec.get("title"))] = rec
        recommendations = list(unique.values())

        priority_order = {"CRITICAL": 1, "HIGH": 2, "MEDIUM": 3, "LOW": 4}
        recommendations.sort(key=lambda item: priority_order.get(item.get("priority", "LOW"), 4))

        if not recommendations:
            recommendations.append({
                "type": "SYSTEM",
                "priority": "LOW",
                "title": "No immediate action required",
                "message": "AI analysis indicates normal operating conditions.",
                "action": "Continue normal monitoring.",
            })

        return recommendations


class OperatorRecommendations:
    """Generates prescriptive action guidance for fleet dispatchers and drivers."""

    @classmethod
    def generate_recommendations(
        cls,
        current: RawTelemetryPacket,
        temp_ai: Optional[AIPredictiveTemperature] = None,
        air_quality_ai: Optional[Dict[str, Any]] = None,
    ) -> List[str]:
        recommendations: List[str] = []
        device_label = current.device_id or "UNKNOWN-NODE"

        # 1. Node connectivity
        has_temp = current.temperature.cargo_temp_c is not None if current.temperature else False
        probe_connected = current.temperature.probe_connected if current.temperature else False
        if not has_temp or not probe_connected:
            recommendations.append(
                f"Sensor node {device_label} is offline or unlinked. Inspect probe battery and wireless radio pairing."
            )

        # 2. Temperature trend (direction-aware wording)
        if temp_ai and temp_ai.risk_level in ("HIGH_RISK_EARLY_WARNING", "BREACH_IMMINENT"):
            rate = float(temp_ai.rate_of_change_c_per_min or 0.0)
            direction = "Cooling" if rate < 0 else "Warming"
            recommendations.append(
                f"Elevated thermal risk! {direction} at {rate:+.2f}°C/min. "
                "Inspect refrigeration unit thermostat and check door seals."
            )

        # 3. Multi-sensor air quality / spoilage alert
        if (
            air_quality_ai
            and air_quality_ai.get("available")
            and float(air_quality_ai.get("risk_score", 0) or 0) >= 60
        ):
            recommendations.append(
                f"Air quality alert ({air_quality_ai.get('event_type')}): "
                f"{air_quality_ai.get('recommended_action')}"
            )

        # 4. Enclosure & Door tamper
        if current.tamper_switch_closed is False:
            recommendations.append(
                "CRITICAL: Enclosure tamper microswitch breached! Verify physical cargo box security immediately."
            )

        # 5. GPS Signal
        has_gps = current.gps.lat is not None and current.gps.lng is not None if current.gps else False
        if not has_gps:
            recommendations.append(
                "GNSS fix acquiring (Cold start or indoor). Awaiting clear view of sky."
            )

        # 6. Cellular 4G signal (None-safe)
        if (
            current.power_network is not None
            and current.power_network.lte_csq_rssi is not None
            and current.power_network.lte_csq_rssi < 10
        ):
            recommendations.append(
                "Weak 4G cellular coverage (CSQ < 10). Transmission may experience buffering delays."
            )

        if not recommendations:
            lo = (
                current.temperature.target_min_c
                if current.temperature and current.temperature.target_min_c is not None
                else 2.0
            )
            hi = (
                current.temperature.target_max_c
                if current.temperature and current.temperature.target_max_c is not None
                else 8.0
            )
            recommendations.append(
                f"All telemetry optimal. Cold-chain operating within compliant {lo:.1f}°C - {hi:.1f}°C band."
            )

        return recommendations


class DriverBehaviorModel:
    """
    Physical IMU-based driver behavior classifier.
    Returns UNKNOWN when physical IMU sensor hardware is absent or not transmitting.
    """

    @classmethod
    def classify_driver_behavior(
        cls,
        current: RawTelemetryPacket,
        history: List[RawTelemetryPacket],
    ) -> AIDriverBehavior:

        imu = current.imu
        if not imu or not getattr(imu, "available", False) or imu.accel_x_g is None:
            return AIDriverBehavior(
                behavior_class="UNKNOWN",
                jerk_magnitude_g_per_s=None,
                vector_g_magnitude=None,
                driver_safety_score_100=None,
                confidence_pct=0.0,
            )

        ax = float(imu.accel_x_g or 0.0)
        ay = float(imu.accel_y_g or 0.0)
        az = float(imu.accel_z_g or 1.0)
        vector_g = round(math.sqrt(ax * ax + ay * ay + az * az), 3)

        jerk = 0.0
        prev_imu_packet = None
        for p in reversed(history):
            if p.imu and getattr(p.imu, "available", False) and p.imu.accel_x_g is not None:
                prev_imu_packet = p
                break

        curr_ts = to_utc(getattr(current, "timestamp", None))
        prev_ts = to_utc(getattr(prev_imu_packet, "timestamp", None)) if prev_imu_packet else None
        if prev_imu_packet and curr_ts is not None and prev_ts is not None:
            dt = max(0.1, (curr_ts - prev_ts).total_seconds())
            pax = float(prev_imu_packet.imu.accel_x_g or 0.0)
            pay = float(prev_imu_packet.imu.accel_y_g or 0.0)
            paz = float(prev_imu_packet.imu.accel_z_g or 1.0)
            prev_vec = math.sqrt(pax * pax + pay * pay + paz * paz)
            jerk = round(abs(vector_g - prev_vec) / dt, 3)

        if getattr(imu, "shock_detected", False) or vector_g >= 3.0:
            b_class, score_deduction = "CRASH_ROLLOVER_IMPACT", 50
        elif ax <= -0.45:
            b_class, score_deduction = "HARSH_BRAKING", 15
        elif ax >= 0.40:
            b_class, score_deduction = "HARSH_ACCELERATION", 10
        elif abs(ay) >= 0.45:
            b_class, score_deduction = "AGGRESSIVE_CORNERING", 15
        elif abs(az - 1.0) >= 0.8:
            b_class, score_deduction = "ROAD_BUMP_SHOCK", 5
        else:
            b_class, score_deduction = "SMOOTH_NORMAL", 0

        harsh_events_count = 0
        valid_imu_packets = 1
        for p in history[-20:]:
            if p.imu and getattr(p.imu, "available", False) and p.imu.accel_x_g is not None:
                valid_imu_packets += 1
                p_ax = float(p.imu.accel_x_g or 0.0)
                p_ay = float(p.imu.accel_y_g or 0.0)
                if p_ax <= -0.45 or p_ax >= 0.40 or abs(p_ay) >= 0.45:
                    harsh_events_count += 1

        safety_score = max(0, min(100, 100 - score_deduction - (harsh_events_count * 5)))
        confidence = 90.0 if valid_imu_packets >= 5 else 60.0

        return AIDriverBehavior(
            behavior_class=b_class,
            jerk_magnitude_g_per_s=jerk,
            vector_g_magnitude=vector_g,
            driver_safety_score_100=safety_score,
            confidence_pct=confidence,
        )
