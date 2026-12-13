"""
Shared utilities for the TracX AI package:
  - Timezone-safe UTC timestamp normalization
  - Chronological history sorting & self-packet filtering
  - Optional multi-sensor environment extraction (Temp/Humidity/CO2/PM2.5/VOC)
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Dict, List, Optional


def to_utc(ts: Optional[datetime]) -> Optional[datetime]:
    """Normalize naive or timezone-aware datetimes to UTC."""
    if ts is None:
        return None
    if ts.tzinfo is None:
        return ts.replace(tzinfo=timezone.utc)
    return ts.astimezone(timezone.utc)


def sort_and_filter_history(current: Any, history: Optional[List[Any]]) -> List[Any]:
    """
    Return history packets sorted oldest -> newest, strictly before `current.timestamp`.
    Prevents reverse-order bugs and self-packet comparisons when store includes `current`.
    """
    if not history:
        return []

    current_ts = to_utc(getattr(current, "timestamp", None))
    valid_items = []
    for pkt in history:
        if pkt is None:
            continue
        pkt_ts = to_utc(getattr(pkt, "timestamp", None))
        if pkt_ts is None:
            continue
        if current_ts is not None and pkt_ts >= current_ts:
            continue
        valid_items.append((pkt_ts, pkt))

    valid_items.sort(key=lambda pair: pair[0])

    # Deduplicate identical timestamps (keep latest entry)
    dedup: Dict[datetime, Any] = {}
    for pkt_ts, pkt in valid_items:
        dedup[pkt_ts] = pkt
    return [dedup[ts] for ts in sorted(dedup.keys())]


def _safe_float(val: Any) -> Optional[float]:
    if val is None:
        return None
    try:
        f = float(val)
        return f if f == f else None  # guard NaN
    except (TypeError, ValueError):
        return None


def _first_attr(obj: Any, names: List[str]) -> Optional[float]:
    if obj is None:
        return None
    for name in names:
        if hasattr(obj, name):
            val = _safe_float(getattr(obj, name))
            if val is not None:
                return val
    return None


def extract_env_reading(packet: Any) -> Dict[str, Optional[float]]:
    """
    Safely extract Temp, Humidity, CO2, PM2.5, and VOC from a telemetry packet.
    Supports nested `environment` / `air_quality` / `temperature` sub-models or flat fields.
    """
    temp_obj = getattr(packet, "temperature", None)
    env_obj = getattr(packet, "environment", None) or getattr(packet, "air_quality", None)

    temperature = (
        _first_attr(temp_obj, ["cargo_temp_c", "temperature_c", "temperature"])
        or _first_attr(env_obj, ["temperature_c", "temperature"])
        or _first_attr(packet, ["cargo_temp_c", "temperature_c", "temperature"])
    )
    humidity = (
        _first_attr(env_obj, ["humidity_pct", "humidity", "rh_pct"])
        or _first_attr(temp_obj, ["humidity_pct", "humidity"])
        or _first_attr(packet, ["humidity_pct", "humidity"])
    )
    co2_ppm = (
        _first_attr(env_obj, ["co2_ppm", "co2"])
        or _first_attr(packet, ["co2_ppm", "co2"])
    )
    pm25 = (
        _first_attr(env_obj, ["pm25_ug_m3", "pm25", "pm2_5"])
        or _first_attr(packet, ["pm25_ug_m3", "pm25", "pm2_5"])
    )
    voc = (
        _first_attr(env_obj, ["voc_alcohol", "voc_index", "tvoc_ppb", "voc"])
        or _first_attr(packet, ["voc_alcohol", "voc_index", "tvoc_ppb", "voc"])
    )

    return {
        "temperature": temperature,
        "humidity": humidity,
        "co2_ppm": co2_ppm,
        "pm25": pm25,
        "voc_alcohol": voc,
    }
