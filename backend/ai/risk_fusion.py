"""
Cross-Model Risk Fusion Engine.

Phase 1 Fixes & Upgrades:
  - Fixed tied highest-score erasure bug in `additional_risk`
  - Removed fragile `locals()` checks
  - Dynamic GPS risk score derived from GPS confidence when `anomaly_score` is absent
  - Optional 5th source: `air_quality_ai` (Temp + CO2 + VOC + PM2.5 spoilage/leak risk)
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional


class AIRiskFusion:

    @classmethod
    def calculate(
        cls,
        temperature_ai=None,
        gps_ai=None,
        tamper_ai=None,
        health_ai=None,
        air_quality_ai: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:

        risks: List[Dict[str, Any]] = []
        temp_risk = 0.0
        gps_score = 0.0
        tamper_score = 0.0
        device_risk = 0.0
        air_risk = 0.0

        # 1. TEMPERATURE RISK
        if temperature_ai is not None:
            temp_risk = float(getattr(temperature_ai, "excursion_risk_pct", 0) or 0)
            temp_level = str(getattr(temperature_ai, "risk_level", "LOW")).upper()
            if temp_risk > 0:
                risks.append({
                    "type": "TEMPERATURE_EXCURSION",
                    "score": min(temp_risk, 100.0),
                    "level": temp_level,
                    "priority": 1,
                })

        # 2. GPS RISK
        if gps_ai is not None:
            gps_anomaly = bool(
                getattr(
                    gps_ai,
                    "anomaly_detected",
                    getattr(gps_ai, "kinematic_anomaly_detected", False),
                )
            )
            if gps_anomaly:
                explicit_score = getattr(gps_ai, "anomaly_score", None)
                if explicit_score is not None:
                    gps_score = float(explicit_score)
                else:
                    conf = float(getattr(gps_ai, "confidence", 0.25) or 0.25)
                    gps_score = round(min(95.0, max(50.0, (1.0 - conf) * 100.0)), 1)
                risks.append({
                    "type": "GPS_ANOMALY",
                    "score": min(gps_score, 100.0),
                    "level": "HIGH",
                    "priority": 2,
                })

        # 3. TAMPER RISK
        if tamper_ai is not None:
            tamper_score = float(
                getattr(
                    tamper_ai,
                    "tamper_risk_score",
                    getattr(tamper_ai, "tamper_score", 0),
                ) or 0
            )
            tamper_level = str(
                getattr(
                    tamper_ai,
                    "threat_level",
                    getattr(tamper_ai, "tamper_threat_level", "SECURE"),
                )
            ).upper()
            if tamper_score > 0:
                risks.append({
                    "type": "TAMPER",
                    "score": min(tamper_score, 100.0),
                    "level": tamper_level,
                    "priority": 1,
                })

        # 4. AIR QUALITY / SPOILAGE RISK (CO2 + VOC + PM2.5)
        if air_quality_ai and air_quality_ai.get("available"):
            air_risk = float(air_quality_ai.get("risk_score", 0) or 0)
            air_level = str(air_quality_ai.get("risk_level", "LOW")).upper()
            if air_risk > 0:
                risks.append({
                    "type": "AIR_QUALITY_SPOILAGE",
                    "score": min(air_risk, 100.0),
                    "level": air_level,
                    "priority": 2,
                })

        # 5. DEVICE HEALTH RISK
        if health_ai is not None:
            health_score = float(
                getattr(
                    health_ai,
                    "health_score_100",
                    getattr(health_ai, "overall_health_score_pct", 100),
                ) or 100
            )
            device_risk = max(0.0, 100.0 - health_score)
            if device_risk > 0:
                risks.append({
                    "type": "DEVICE_HEALTH",
                    "score": min(device_risk, 100.0),
                    "level": (
                        "CRITICAL" if device_risk >= 60
                        else "HIGH" if device_risk >= 40
                        else "MEDIUM" if device_risk >= 20
                        else "LOW"
                    ),
                    "priority": 3,
                })

        sources_dict = {
            "temperature": round(temp_risk, 1),
            "gps": round(gps_score, 1),
            "tamper": round(tamper_score, 1),
            "air_quality": round(air_risk, 1),
            "health": round(device_risk, 1),
        }

        if not risks:
            return {
                "overall_risk_score": 0.0,
                "risk_level": "LOW",
                "primary_risk": "NONE",
                "recommended_action": "Continue normal monitoring",
                "risk_sources": sources_dict,
                "breakdown": sources_dict,
                "risk_events": [],
            }

        # Select primary risk: lowest priority number first, highest score tie-breaker
        primary = min(risks, key=lambda r: (r["priority"], -r["score"]))

        # Base = highest score; every other independent risk (even if tied) adds 15%
        highest_score = max(r["score"] for r in risks)
        additional_risk = (sum(r["score"] for r in risks) - highest_score) * 0.15
        overall_score = min(100.0, round(highest_score + additional_risk, 1))

        if overall_score >= 80:
            overall_level = "CRITICAL"
        elif overall_score >= 60:
            overall_level = "HIGH"
        elif overall_score >= 35:
            overall_level = "MEDIUM"
        else:
            overall_level = "LOW"

        actions = {
            "TEMPERATURE_EXCURSION": "Inspect refrigeration system and cargo temperature",
            "GPS_ANOMALY": "Verify GPS signal and device location",
            "TAMPER": "Inspect container security and tamper switch",
            "AIR_QUALITY_SPOILAGE": (
                air_quality_ai.get("recommended_action", "Inspect cargo air quality and enclosure")
                if air_quality_ai else "Inspect cargo air quality and enclosure"
            ),
            "DEVICE_HEALTH": "Inspect device connectivity and sensors",
        }

        return {
            "overall_risk_score": overall_score,
            "risk_level": overall_level,
            "primary_risk": primary["type"],
            "recommended_action": actions.get(primary["type"], "Inspect device"),
            "risk_sources": sources_dict,
            "breakdown": sources_dict,
            "risk_events": risks,
        }
