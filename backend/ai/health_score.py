"""
AI Model #4: Predictive Device Health Evaluation.

Phase 1 Fixes:
  - Evaluates battery risk & deducts penalty BEFORE finalizing score/status/recommendations
  - Eliminates double penalty when temperature probe is disconnected
  - Calculates time-normalized battery discharge velocity (%/hour) using UTC timestamps
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import List

from ..schemas.telemetry import RawTelemetryPacket
from ..schemas.ai import AIPredictiveDeviceHealth
from ._utils import to_utc


class HealthScoreModel:
    """Device health evaluation from real telemetry without fabricated values."""

    @classmethod
    def predict_device_health(
        cls,
        current: RawTelemetryPacket,
        history: List[RawTelemetryPacket],
    ) -> AIPredictiveDeviceHealth:

        score = 100.0
        risk_factors: List[str] = []
        recommendations: List[str] = []

        # 1. TELEMETRY FRESHNESS
        freshness_penalty = 0
        curr_ts = to_utc(getattr(current, "timestamp", None))
        if curr_ts is not None:
            now = datetime.now(timezone.utc)
            age_seconds = max(0.0, (now - curr_ts).total_seconds())
            if age_seconds > 300:
                freshness_penalty = 20
                risk_factors.append("Telemetry is older than 5 minutes")
                recommendations.append("Check gateway connectivity and telemetry transmission")
            elif age_seconds > 120:
                freshness_penalty = 10
                risk_factors.append("Telemetry freshness is degraded")
        score -= freshness_penalty

        # 2. NETWORK HEALTH
        network_penalty = 0
        power = current.power_network
        if power is not None and power.lte_csq_rssi is not None:
            rssi = power.lte_csq_rssi
            if rssi < 8:
                network_penalty = 15
                risk_factors.append("Very weak cellular signal")
                recommendations.append("Check antenna, SIM connectivity and network coverage")
            elif rssi < 14:
                network_penalty = 8
                risk_factors.append("Weak cellular signal")
        score -= network_penalty

        # 3. NODE / SENSOR CONNECTIVITY & TEMPERATURE SENSOR
        node_penalty = 0
        imu_avail = getattr(current.imu, "available", True) if current.imu else False
        if not imu_avail:
            node_penalty += 5
            risk_factors.append("IMU telemetry is unavailable")

        probe_connected = current.temperature.probe_connected if current.temperature else False
        cargo_temp = current.temperature.cargo_temp_c if current.temperature else None
        if not probe_connected:
            node_penalty += 15
            risk_factors.append("Temperature probe is disconnected")
            recommendations.append("Inspect temperature sensor connection")
        elif cargo_temp is None:
            node_penalty += 15
            risk_factors.append("Cargo temperature data unavailable")
            recommendations.append("Check temperature probe connectivity")
        score -= node_penalty

        # 4. GPS HEALTH
        gps_penalty = 0
        gps = current.gps
        if gps is None or gps.lat is None or gps.lng is None:
            gps_penalty += 10
            risk_factors.append("GPS position unavailable")
        if gps is not None and gps.fix_status == "NO_FIX":
            gps_penalty += 5
        score -= gps_penalty

        # 5. SECURITY / TAMPER
        if current.tamper_switch_closed is False:
            score -= 25
            risk_factors.append("Tamper switch is open")
            recommendations.append("Inspect the gateway enclosure immediately")

        # 6. BATTERY FAILURE RISK & PENALTY (BEFORE FINAL SCORE/STATUS)
        battery_failure_risk = "Not Available"
        battery_penalty = 0
        if power is not None and power.battery_pct is not None:
            bp = float(power.battery_pct)
            if bp <= 15:
                battery_failure_risk = "CRITICAL"
                battery_penalty = 25
                risk_factors.append("Backup battery critically depleted")
                recommendations.append("Recharge or replace internal backup battery immediately")
            elif bp <= 25:
                battery_failure_risk = "ELEVATED"
                battery_penalty = 12
                risk_factors.append("Backup battery low (<25%)")
                recommendations.append("Schedule backup battery recharge")
            else:
                hist_bats = []
                for p in history:
                    pts = to_utc(getattr(p, "timestamp", None))
                    if pts is not None and p.power_network and p.power_network.battery_pct is not None:
                        hist_bats.append((pts, float(p.power_network.battery_pct)))
                hist_bats.sort(key=lambda item: item[0])

                rapid_discharge = False
                if len(hist_bats) >= 5 and curr_ts is not None:
                    oldest_ts, oldest_bp = hist_bats[0]
                    hours = max(0.05, (curr_ts - oldest_ts).total_seconds() / 3600.0)
                    drop = oldest_bp - bp
                    if drop > 15.0 or (drop / hours) > 10.0:
                        rapid_discharge = True

                if rapid_discharge:
                    battery_failure_risk = "RAPID_DISCHARGE"
                    battery_penalty = 10
                    risk_factors.append("Abnormal battery discharge velocity detected")
                    recommendations.append("Inspect charging circuit and backup battery health")
                else:
                    battery_failure_risk = "LOW"
        score -= battery_penalty

        # 7. HISTORY BASED RELIABILITY
        history_factor = 0
        if len(history) >= 10:
            missing_temp = sum(
                1 for p in history
                if p.temperature is None or p.temperature.cargo_temp_c is None
            )
            missing_gps = sum(
                1 for p in history
                if p.gps is None or p.gps.lat is None or p.gps.lng is None
            )
            if (missing_temp / len(history)) > 0.30:
                history_factor += 5
                risk_factors.append("Frequent temperature data gaps detected")
            if (missing_gps / len(history)) > 0.40:
                history_factor += 5
                risk_factors.append("Frequent GPS data gaps detected")
        score -= history_factor

        # FINAL SCORE & STATUS
        score = max(0.0, min(100.0, round(score, 1)))
        if score >= 90:
            status = "HEALTHY"
        elif score >= 75:
            status = "GOOD"
        elif score >= 60:
            status = "WARNING"
        elif score >= 40:
            status = "DEGRADED"
        else:
            status = "CRITICAL"

        if not recommendations:
            fallback_map = {
                "HEALTHY": "Device operating normally",
                "GOOD": "Continue normal monitoring",
                "WARNING": "Monitor device telemetry closely",
                "DEGRADED": "Inspect device connectivity and sensors",
                "CRITICAL": "Immediate device inspection required",
            }
            recommendations.append(fallback_map[status])

        risk_factors = list(dict.fromkeys(risk_factors))
        recommendations = list(dict.fromkeys(recommendations))

        if len(history) >= 20:
            confidence = 92.0
        elif len(history) >= 6:
            confidence = 70.0
        elif len(history) >= 3:
            confidence = 35.0
        else:
            confidence = 0.0

        return AIPredictiveDeviceHealth(
            health_score_100=score,
            health_status=status,
            predicted_failure_risk=battery_failure_risk,
            battery_failure_risk=battery_failure_risk,
            risk_factors=risk_factors,
            recommendations=recommendations,
            confidence_pct=confidence,
        )
