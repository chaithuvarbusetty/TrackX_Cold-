"""
Adapter bridging coldchain_db flat telemetry dicts -> Phase 1+2 AIEngine.
"""

from __future__ import annotations

from dataclasses import asdict, is_dataclass
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from ..schemas.telemetry import (
    EnvironmentData,
    GPSCoordinates,
    IMUData,
    PowerAndNetwork,
    RawTelemetryPacket,
    TemperatureReading,
)
from .ai_engine import AIEngine
from .coldchain_metrics import (
    compute_coldchain_physics_metrics,
    compute_energy_efficiency_metrics,
    compute_fefo_shelf_life,
)
from ..services.ambient_forecast import compute_ambient_thermal_advisor
from ..services.driver_alert import evaluate_driver_alert_loop


def dict_to_raw_packet(
    row: Dict[str, Any],
    dev: Optional[Dict[str, Any]] = None,
) -> RawTelemetryPacket:
    """Converts a coldchain_db telemetry dict into a RawTelemetryPacket."""
    rec_ms = int(row.get("recorded_at_ms") or 0)
    ts = (
        datetime.fromtimestamp(rec_ms / 1000.0, tz=timezone.utc)
        if rec_ms > 0
        else datetime.now(timezone.utc)
    )
    t_min = float(dev["target_min_c"]) if dev and dev.get("target_min_c") is not None else 2.0
    t_max = float(dev["target_max_c"]) if dev and dev.get("target_max_c") is not None else 8.0
    cargo_type = str(dev.get("cargo_type") or "") if dev else None

    cargo_temp = row.get("cargo_temp_c")
    probe_ok = cargo_temp is not None
    door_closed = str(row.get("door_status") or "SEALED").upper() != "OPEN"
    tamper = bool(row.get("tamper", False))

    bat_raw = row.get("battery_pct")
    bat_int = max(0, min(100, int(round(float(bat_raw))))) if bat_raw is not None else None
    csq_raw = row.get("lte_csq")
    csq_int = max(0, min(31, int(csq_raw))) if csq_raw is not None else None

    return RawTelemetryPacket(
        device_id=str(row.get("device_id") or "GW-001"),
        timestamp=ts,
        gps=GPSCoordinates(
            lat=float(row["lat"]) if row.get("lat") is not None else None,
            lng=float(row["lng"]) if row.get("lng") is not None else None,
            speed_kmh=float(row["speed_kmh"]) if row.get("speed_kmh") is not None else 0.0,
            heading_deg=float(row["heading_deg"]) if row.get("heading_deg") is not None else 0.0,
            altitude_m=float(row["altitude_m"]) if row.get("altitude_m") is not None else None,
            satellites_count=int(row["satellites"]) if row.get("satellites") is not None else None,
            fix_status="3D_FIX" if row.get("lat") is not None and row.get("lng") is not None else "NO_FIX",
        ),
        temperature=TemperatureReading(
            cargo_temp_c=float(cargo_temp) if cargo_temp is not None else None,
            ambient_temp_c=float(row["ambient_temp_c"]) if row.get("ambient_temp_c") is not None else None,
            target_min_c=t_min,
            target_max_c=t_max,
            cargo_type=cargo_type,
            probe_connected=probe_ok,
        ),
        imu=IMUData(),
        tamper_switch_closed=door_closed and not tamper,
        power_network=PowerAndNetwork(
            battery_pct=bat_int,
            external_power_connected=bool(row.get("compressor_active", True)),
            lte_csq_rssi=csq_int,
        ),
        environment=EnvironmentData(
            humidity_pct=float(row["humidity_pct"]) if row.get("humidity_pct") is not None else None,
            co2_ppm=float(row["co2_ppm"]) if row.get("co2_ppm") is not None else None,
            pm25_ug_m3=float(row["pm25"]) if row.get("pm25") is not None else None,
            voc_alcohol=(
                float(row["voc_alcohol"])
                if row.get("voc_alcohol") is not None
                else (float(row["voc_rel"]) if row.get("voc_rel") is not None else None)
            ),
        ),
    )


def _serialize_ai_value(val: Any) -> Any:
    if is_dataclass(val) and not isinstance(val, type):
        return asdict(val)
    if hasattr(val, "model_dump"):
        return val.model_dump()
    if isinstance(val, dict):
        return {k: _serialize_ai_value(v) for k, v in val.items()}
    if isinstance(val, list):
        return [_serialize_ai_value(v) for v in val]
    return val


def evaluate_history_with_phase2(
    device_id: str,
    history: List[Dict[str, Any]],
    dev: Optional[Dict[str, Any]] = None,
    log_prediction: bool = False,
) -> Optional[Dict[str, Any]]:
    """Evaluates the latest telemetry row + history using Phase 1+2 AIEngine."""
    if not history:
        return None
    packets = [dict_to_raw_packet(r, dev=dev) for r in history[-60:]]
    current = packets[-1]
    prev = packets[:-1]
    res = AIEngine.evaluate(
        current,
        log_prediction=log_prediction,
        history_override=prev,
    )
    t_min = float(dev["target_min_c"]) if dev and dev.get("target_min_c") is not None else 2.0
    t_max = float(dev["target_max_c"]) if dev and dev.get("target_max_c") is not None else 8.0
    cargo_type = dev.get("cargo_type") if dev else None
    physics_metrics = compute_coldchain_physics_metrics(
        history, target_min_c=t_min, target_max_c=t_max, cargo_type=cargo_type
    )
    ambient_advisor = compute_ambient_thermal_advisor(
        history, target_min_c=t_min, target_max_c=t_max, physics_metrics=physics_metrics
    )
    air_quality_serialized = _serialize_ai_value(res.get("air_quality_intelligence"))
    fefo_shelf_life = compute_fefo_shelf_life(
        cargo_type=cargo_type,
        physics_metrics=physics_metrics,
        air_quality=air_quality_serialized if isinstance(air_quality_serialized, dict) else None,
        target_min_c=t_min,
        target_max_c=t_max,
        history=history,
        shelf_life_days=dev.get("shelf_life_days") if dev else None,
        cargo_loaded_at_ms=dev.get("cargo_loaded_at_ms") if dev else None,
    )
    f_mode = str(dev.get("fuel_mode") or "DIESEL_LPH") if dev else "DIESEL_LPH"
    f_rate = float(dev["fuel_rate"]) if (dev and dev.get("fuel_rate") is not None) else 2.5
    tariff = float(dev["tariff_inr"]) if (dev and dev.get("tariff_inr") is not None) else 95.0
    energy_efficiency = compute_energy_efficiency_metrics(
        history=history,
        physics_metrics=physics_metrics,
        fuel_mode=f_mode,
        rated_power_kw=f_rate if f_mode == "ELECTRIC_KWH" else 3.5,
        energy_tariff_inr=tariff if f_mode == "ELECTRIC_KWH" else 9.5,
        diesel_lph=f_rate if f_mode == "DIESEL_LPH" else 2.5,
        diesel_price_inr=tariff if f_mode == "DIESEL_LPH" else 95.0,
    )
    driver_alert = evaluate_driver_alert_loop(
        device_id=device_id,
        history=history[:-1],
        latest=history[-1],
        target_min_c=t_min,
        target_max_c=t_max,
        dispatch_external=False,
    )
    return {
        "prediction_id": res.get("prediction_id"),
        "model_version": res.get("model_version"),
        "incident_classification": _serialize_ai_value(res.get("incident_classification")),
        "air_quality_intelligence": air_quality_serialized,
        "risk_fusion": _serialize_ai_value(res.get("risk_fusion")),
        "ai_recommendations": _serialize_ai_value(res.get("recommendations")),
        "device_health": _serialize_ai_value(res.get("device_health")),
        "gps_intelligence": _serialize_ai_value(res.get("gps_intelligence")),
        "ml_ops": _serialize_ai_value(res.get("ml_ops")),
        "coldchain_metrics": physics_metrics,
        "ambient_advisor": ambient_advisor,
        "fefo_shelf_life": fefo_shelf_life,
        "energy_efficiency": energy_efficiency,
        "driver_alert": driver_alert,
    }
