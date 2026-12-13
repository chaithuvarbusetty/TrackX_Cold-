"""
AI Model #1: Hybrid Predictive Cold-Chain Temperature Excursion Forecasting.

Phase 1 Upgrade:
  - Normalizes all timestamps to UTC (prevents naive vs. aware crashes)
  - Uses trained ML models (`models.joblib`) when >= 7 samples exist, with automatic OLS fallback
  - Guards near-zero slopes (prevents absurd time-to-breach values) and integrates +60m watch risk
"""

from __future__ import annotations

from datetime import datetime
from typing import List, Optional, Tuple

import numpy as np

from ..models import RawTelemetryPacket, AIPredictiveTemperature
from ._utils import to_utc
from .ml_registry import MLModelRegistry


class TemperaturePredictor:
    """Hybrid ML + OLS predictive temperature model for cold-chain monitoring."""

    HISTORY_WINDOW = 20
    DEFAULT_MAX_SAFE_TEMP = 8.0
    DEFAULT_MIN_SAFE_TEMP = 2.0

    MIN_EFFECTIVE_SLOPE = 0.002   # °C/min floor
    MODERATE_RATE = 0.05          # °C/min
    HIGH_RATE = 0.15              # °C/min

    MAX_CONFIDENCE = 95.0
    MIN_SAMPLES = 3

    @classmethod
    def predict(
        cls,
        current: RawTelemetryPacket,
        history: List[RawTelemetryPacket],
    ) -> AIPredictiveTemperature:

        current_temp = cls._get_current_temperature(current)
        if current_temp is None:
            return cls._no_temperature_response()

        min_safe, max_safe = cls._get_safe_limits(current)
        samples = cls._build_temperature_samples(current=current, history=history)

        if len(samples) < cls.MIN_SAMPLES:
            return cls._insufficient_data_response(
                current_temp=current_temp,
                sample_count=len(samples),
            )

        slope, regression_quality = cls._calculate_temperature_slope(samples)

        # Default OLS projections
        forecast_15m = round(current_temp + (slope * 15.0), 2)
        forecast_30m = round(current_temp + (slope * 30.0), 2)
        forecast_60m = round(current_temp + (slope * 60.0), 2)

        # Hybrid ML override when cold-box ML bundle & >= 7 samples are available
        cargo_type = getattr(current.temperature, "cargo_type", None) if current.temperature else None
        ml_preds = MLModelRegistry.predict_cold_box_temperature(
            temps=[t for _, t in samples],
            cargo_type=cargo_type,
        )
        used_ml = ml_preds is not None
        if used_ml:
            forecast_15m = ml_preds[15]
            forecast_30m = ml_preds[30]
            forecast_60m = ml_preds[60]

        (
            risk_pct,
            risk_level,
            time_to_breach,
            possible_cause,
            recommendation,
            action_summary,
        ) = cls._calculate_risk(
            current_temp=current_temp,
            forecast_15m=forecast_15m,
            forecast_30m=forecast_30m,
            forecast_60m=forecast_60m,
            slope=slope,
            min_safe=min_safe,
            max_safe=max_safe,
        )

        confidence = cls._calculate_confidence(
            sample_count=len(samples),
            regression_quality=regression_quality,
            used_ml=used_ml,
        )

        return AIPredictiveTemperature(
            current_temp_c=round(current_temp, 2),
            rate_of_change_c_per_min=round(slope, 4),
            predicted_temp_15m_c=forecast_15m,
            predicted_temp_30m_c=forecast_30m,
            predicted_temp_60m_c=forecast_60m,
            excursion_risk_pct=round(risk_pct, 1),
            risk_level=risk_level,
            estimated_time_to_breach_min=(
                round(time_to_breach, 1) if time_to_breach is not None else None
            ),
            ai_recommendation=recommendation,
            confidence_pct=round(confidence, 1),
            possible_cause=possible_cause,
            action_summary=action_summary,
        )

    @staticmethod
    def _get_current_temperature(packet: RawTelemetryPacket) -> Optional[float]:
        if packet.temperature is None or packet.temperature.cargo_temp_c is None:
            return None
        try:
            return float(packet.temperature.cargo_temp_c)
        except (TypeError, ValueError):
            return None

    @classmethod
    def _get_safe_limits(cls, packet: RawTelemetryPacket) -> Tuple[float, float]:
        temperature = packet.temperature
        if temperature is None:
            return cls.DEFAULT_MIN_SAFE_TEMP, cls.DEFAULT_MAX_SAFE_TEMP

        min_safe = (
            temperature.target_min_c
            if temperature.target_min_c is not None
            else cls.DEFAULT_MIN_SAFE_TEMP
        )
        max_safe = (
            temperature.target_max_c
            if temperature.target_max_c is not None
            else cls.DEFAULT_MAX_SAFE_TEMP
        )
        return float(min_safe), float(max_safe)

    @classmethod
    def _build_temperature_samples(
        cls,
        current: RawTelemetryPacket,
        history: List[RawTelemetryPacket],
    ) -> List[Tuple[datetime, float]]:

        timestamp_map: dict[datetime, float] = {}

        for packet in history:
            if packet is None or packet.temperature is None:
                continue
            temp = packet.temperature.cargo_temp_c
            ts = to_utc(packet.timestamp)
            if temp is None or ts is None:
                continue
            try:
                timestamp_map[ts] = float(temp)
            except (TypeError, ValueError):
                continue

        current_temp = cls._get_current_temperature(current)
        current_ts = to_utc(current.timestamp)
        if current_temp is not None and current_ts is not None:
            timestamp_map[current_ts] = current_temp

        samples = sorted(timestamp_map.items(), key=lambda item: item[0])
        if len(samples) > cls.HISTORY_WINDOW:
            samples = samples[-cls.HISTORY_WINDOW:]
        return samples

    @staticmethod
    def _calculate_temperature_slope(
        samples: List[Tuple[datetime, float]],
    ) -> Tuple[float, float]:
        if len(samples) < 2:
            return 0.0, 0.0

        first_ts = samples[0][0]
        times = np.array(
            [(ts - first_ts).total_seconds() / 60.0 for ts, _ in samples],
            dtype=float,
        )
        temperatures = np.array([temp for _, temp in samples], dtype=float)

        if len(np.unique(times)) < 2 or (times[-1] - times[0]) <= 0:
            return 0.0, 0.0

        slope, intercept = np.polyfit(times, temperatures, 1)
        slope = float(slope)
        intercept = float(intercept)

        predicted = slope * times + intercept
        residual_sum = float(np.sum((temperatures - predicted) ** 2))
        total_sum = float(np.sum((temperatures - np.mean(temperatures)) ** 2))

        if total_sum <= 1e-12:
            regression_quality = 1.0
        else:
            regression_quality = max(0.0, min(1.0, 1.0 - (residual_sum / total_sum)))

        return slope, regression_quality

    @classmethod
    def _calculate_risk(
        cls,
        current_temp: float,
        forecast_15m: float,
        forecast_30m: float,
        forecast_60m: float,
        slope: float,
        min_safe: float,
        max_safe: float,
    ):
        risk_pct = 5.0
        risk_level = "LOW_NORMAL"
        time_to_breach: Optional[float] = None
        possible_cause = "Normal steady-state refrigeration operation"
        recommendation = "Temperature optimal. Cold-chain refrigeration operating normally."
        action_summary = "Maintain normal route schedule. No intervention needed."

        # CASE 1: CURRENT UPPER BREACH
        if current_temp > max_safe:
            return (
                100.0,
                "BREACH_IMMINENT",
                0.0,
                "Refrigeration compressor failure, power loss, or prolonged door breach",
                "CRITICAL: Temperature breached upper limit. Check reefer unit immediately.",
                "Stop at the nearest safe location. Check refrigeration unit, thermostat, power supply and cargo door seal.",
            )

        # CASE 2: CURRENT LOWER BREACH
        if current_temp < min_safe:
            return (
                100.0,
                "BREACH_IMMINENT",
                0.0,
                "Thermostat overshoot or defrost/control failure",
                "CRITICAL: Temperature breached lower limit. Inspect reefer thermostat.",
                "Check thermostat and refrigeration control immediately.",
            )

        # CASE 3: WARMING (or ML-predicted upper breach)
        if slope >= cls.MIN_EFFECTIVE_SLOPE or forecast_30m >= max_safe or forecast_60m >= max_safe:
            degrees_to_upper = max(0.0, max_safe - current_temp)
            if slope >= cls.MIN_EFFECTIVE_SLOPE:
                time_to_breach = min(720.0, degrees_to_upper / slope)

            if forecast_15m >= max_safe:
                ttb_val = time_to_breach if time_to_breach is not None else 15.0
                risk_pct = min(100.0, max(80.0, 100.0 - (ttb_val / 15.0 * 20.0)))
                risk_level = "HIGH_RISK_EARLY_WARNING"
                possible_cause = "Cooling efficiency reduction, refrigeration issue, or prolonged cargo-door opening"
                recommendation = (
                    f"WARNING: Temperature rising at {slope:+.3f}°C/min. "
                    f"Upper limit ({max_safe:.1f}°C) may be breached in ~{ttb_val:.1f} minutes."
                )
                action_summary = "Verify refrigeration unit and confirm cargo door is sealed."
            elif forecast_30m >= max_safe:
                risk_pct = 65.0
                risk_level = "MODERATE_WATCH"
                possible_cause = "Elevated thermal load or reduced refrigeration efficiency"
                recommendation = (
                    f"CAUTION: Temperature rising at {slope:+.3f}°C/min; "
                    f"predicted to reach {forecast_30m:.1f}°C within 30 min."
                )
                action_summary = "Monitor temperature trajectory over the next 10 minutes."
            elif forecast_60m >= max_safe or slope >= cls.HIGH_RATE:
                risk_pct = 45.0
                risk_level = "MODERATE_WATCH"
                possible_cause = "Gradual warming trend approaching upper safe threshold"
                recommendation = (
                    f"Temperature trending upward ({slope:+.3f}°C/min; 60m forecast {forecast_60m:.1f}°C)."
                )
                action_summary = "Monitor the reefer unit and cargo door status."
            elif slope >= cls.MODERATE_RATE:
                risk_pct = 25.0
                risk_level = "LOW_NORMAL"
                possible_cause = "Minor warming trend"
                recommendation = "Minor temperature increase detected. No immediate intervention required."
                action_summary = "Continue normal monitoring."

        # CASE 4: COOLING (or ML-predicted lower breach)
        elif slope <= -cls.MIN_EFFECTIVE_SLOPE or forecast_30m <= min_safe or forecast_60m <= min_safe:
            degrees_to_lower = max(0.0, current_temp - min_safe)
            if slope <= -cls.MIN_EFFECTIVE_SLOPE:
                time_to_breach = min(720.0, degrees_to_lower / abs(slope))

            if forecast_15m <= min_safe:
                ttb_val = time_to_breach if time_to_breach is not None else 15.0
                risk_pct = 85.0
                risk_level = "HIGH_RISK_EARLY_WARNING"
                possible_cause = "Continuous compressor pull-down or thermostat regulation issue"
                recommendation = (
                    f"WARNING: Temperature falling at {slope:+.3f}°C/min. "
                    f"Lower limit ({min_safe:.1f}°C) may be breached in ~{ttb_val:.1f} minutes."
                )
                action_summary = "Inspect thermostat cutoff sensors and refrigeration control."
            elif forecast_30m <= min_safe:
                risk_pct = 60.0
                risk_level = "MODERATE_WATCH"
                possible_cause = "Extended cooling cycle"
                recommendation = (
                    f"Temperature falling toward lower limit ({min_safe:.1f}°C); 30m forecast {forecast_30m:.1f}°C."
                )
                action_summary = "Monitor refrigeration control."
            elif forecast_60m <= min_safe or abs(slope) >= cls.HIGH_RATE:
                risk_pct = 40.0
                risk_level = "MODERATE_WATCH"
                possible_cause = "Rapid cooling trend"
                recommendation = "Temperature is falling rapidly toward lower limit."
                action_summary = "Check thermostat regulation."
            elif abs(slope) >= cls.MODERATE_RATE:
                risk_pct = 20.0
                risk_level = "LOW_NORMAL"
                possible_cause = "Normal cooling cycle"
                recommendation = "Temperature is decreasing within the expected range."
                action_summary = "Continue normal monitoring."

        # CASE 5: STABLE
        else:
            total_range = max_safe - min_safe
            if total_range > 0:
                distance_to_edge = min(abs(current_temp - min_safe), abs(max_safe - current_temp))
                edge_factor = 1.0 - (distance_to_edge / (total_range / 2.0))
                risk_pct = max(5.0, min(30.0, edge_factor * 30.0))

        return (
            risk_pct,
            risk_level,
            time_to_breach,
            possible_cause,
            recommendation,
            action_summary,
        )

    @classmethod
    def _calculate_confidence(
        cls,
        sample_count: int,
        regression_quality: float,
        used_ml: bool = False,
    ) -> float:
        if sample_count < 3:
            base_confidence = 40.0
        elif sample_count < 5:
            base_confidence = 60.0
        elif sample_count < 10:
            base_confidence = 75.0
        elif sample_count < 15:
            base_confidence = 85.0
        else:
            base_confidence = 90.0

        quality_factor = (
            0.85 + (regression_quality * 0.15)
            if used_ml
            else 0.70 + (regression_quality * 0.30)
        )
        return min(cls.MAX_CONFIDENCE, max(0.0, base_confidence * quality_factor))

    @staticmethod
    def _no_temperature_response() -> AIPredictiveTemperature:
        return AIPredictiveTemperature(
            current_temp_c=None,
            rate_of_change_c_per_min=0.0,
            predicted_temp_15m_c=None,
            predicted_temp_30m_c=None,
            predicted_temp_60m_c=None,
            excursion_risk_pct=0.0,
            risk_level="LOW_NORMAL",
            estimated_time_to_breach_min=None,
            ai_recommendation="EC200U Gateway connected. Awaiting sensor node telemetry.",
            confidence_pct=0.0,
            possible_cause="Awaiting wireless sensor node reading",
            action_summary="Gateway online. Sensor node awaiting transmission.",
        )

    @staticmethod
    def _insufficient_data_response(current_temp: float, sample_count: int) -> AIPredictiveTemperature:
        required = 3
        return AIPredictiveTemperature(
            current_temp_c=round(current_temp, 2),
            rate_of_change_c_per_min=0.0,
            predicted_temp_15m_c=None,
            predicted_temp_30m_c=None,
            predicted_temp_60m_c=None,
            excursion_risk_pct=0.0,
            risk_level="LOW_NORMAL",
            estimated_time_to_breach_min=None,
            ai_recommendation=(
                f"Acquiring thermal baseline ({sample_count}/{required} packets). "
                f"Awaiting minimum {required} valid temperature cycles."
            ),
            confidence_pct=0.0,
            possible_cause="Insufficient historical telemetry to calculate reliable dT/dt.",
            action_summary=f"Collecting thermal baseline ({sample_count}/{required} packets).",
        )
