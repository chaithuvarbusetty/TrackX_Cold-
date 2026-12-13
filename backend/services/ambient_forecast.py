"""Ambient weather forecast + thermal heat-load & pre-cool advisor for ColdChain (TracX)."""

from __future__ import annotations

import json
import math
import time
import urllib.request
from typing import Any, Dict, List, Optional, Tuple

# In-memory cache: {(round(lat, 2), round(lng, 2)): (fetched_epoch_s, hourly_list)}
_WEATHER_CACHE: Dict[Tuple[float, float], Tuple[float, List[Dict[str, Any]]]] = {}
_CACHE_TTL_SECONDS = 900  # 15 minutes


def _fetch_open_meteo_hourly(lat: float, lng: float) -> Optional[List[Dict[str, Any]]]:
    """Fetch next 7 hours of ambient temperature (2m) from Open-Meteo (no API key)."""
    key = (round(lat, 2), round(lng, 2))
    now = time.time()
    cached = _WEATHER_CACHE.get(key)
    if cached and (now - cached[0]) < _CACHE_TTL_SECONDS:
        return cached[1]

    url = (
        f"https://api.open-meteo.com/v1/forecast"
        f"?latitude={lat:.4f}&longitude={lng:.4f}"
        f"&hourly=temperature_2m&forecast_hours=8&timezone=auto"
    )
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "ColdChain-TracX/2.0"})
        with urllib.request.urlopen(req, timeout=2.5) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        hourly = data.get("hourly") or {}
        times = hourly.get("time") or []
        temps = hourly.get("temperature_2m") or []
        if not temps:
            return None

        points: List[Dict[str, Any]] = []
        for idx, temp_val in enumerate(temps[:7]):
            if temp_val is None:
                continue
            t_str = str(times[idx]) if idx < len(times) else ""
            hhmm = t_str.split("T")[-1][:5] if "T" in t_str else f"+{idx}h"
            points.append({
                "hour_offset": idx,
                "label": "Now" if idx == 0 else f"+{idx}h",
                "clock_time": hhmm,
                "ambient_temp_c": round(float(temp_val), 1),
            })
        if points:
            _WEATHER_CACHE[key] = (now, points)
            return points
    except Exception:
        return None
    return None


def _build_diurnal_fallback(base_ambient_c: float) -> List[Dict[str, Any]]:
    """Fallback diurnal ambient curve anchored to the vehicle's latest ambient reading."""
    now_local = time.localtime()
    base_hour = now_local.tm_hour
    points: List[Dict[str, Any]] = []
    for idx in range(7):
        hr = (base_hour + idx) % 24
        # Typical Indian afternoon peak around 14:30 (+4.5 C above morning baseline)
        diurnal_offset = 3.8 * math.sin(math.pi * max(0, min(12, hr - 6)) / 12.0) - (
            3.8 * math.sin(math.pi * max(0, min(12, base_hour - 6)) / 12.0)
        )
        temp_val = round(base_ambient_c + diurnal_offset, 1)
        points.append({
            "hour_offset": idx,
            "label": "Now" if idx == 0 else f"+{idx}h",
            "clock_time": f"{hr:02d}:00",
            "ambient_temp_c": temp_val,
        })
    return points


def compute_ambient_thermal_advisor(
    history: List[Dict[str, Any]],
    target_min_c: float,
    target_max_c: float,
    physics_metrics: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """
    Predicts future outside ambient temperature along the vehicle's GPS position,
    estimates ambient-driven chamber heat gain, and recommends a pre-cool setpoint.
    """
    if not history:
        return {"available": False, "reason": "NO_TELEMETRY"}

    latest = history[-1]
    cargo_temp = latest.get("cargo_temp_c")
    if cargo_temp is None:
        return {"available": False, "reason": "NO_CARGO_TEMP"}
    cargo_c = float(cargo_temp)

    # Latest valid GPS coordinates
    lat, lng = None, None
    for row in reversed(history[-30:]):
        rlat, rlng = row.get("lat"), row.get("lng")
        if rlat is not None and rlng is not None and (float(rlat) != 0.0 or float(rlng) != 0.0):
            lat, lng = float(rlat), float(rlng)
            break

    # Latest ambient reading from sensor if present
    sensor_ambient = None
    for row in reversed(history[-15:]):
        if row.get("ambient_temp_c") is not None:
            sensor_ambient = float(row["ambient_temp_c"])
            break

    weather_pts = _fetch_open_meteo_hourly(lat, lng) if (lat is not None and lng is not None) else None
    if weather_pts:
        source = "open-meteo"
        hourly_forecast = weather_pts
    else:
        source = "diurnal_fallback"
        hourly_forecast = _build_diurnal_fallback(sensor_ambient if sensor_ambient is not None else 32.0)

    ambient_now_c = sensor_ambient if sensor_ambient is not None else hourly_forecast[0]["ambient_temp_c"]
    peak_pt = max(hourly_forecast, key=lambda p: p["ambient_temp_c"])
    ambient_peak_c = float(peak_pt["ambient_temp_c"])

    delta_now = max(1.0, ambient_now_c - cargo_c)
    delta_peak = max(1.0, ambient_peak_c - cargo_c)
    heat_load_surge_pct = round(((delta_peak - delta_now) / delta_now) * 100.0, 1)

    # Extract truck-specific k_leak and cooling capacity from Phase 2 physics
    ins = (physics_metrics or {}).get("insulation_leak") or {}
    pd = (physics_metrics or {}).get("pull_down") or {}

    measured_warm_rate = ins.get("warming_rate_c_per_min")
    if measured_warm_rate is not None and float(measured_warm_rate) > 0:
        warm_now_c_per_min = float(measured_warm_rate)
        k_leak = warm_now_c_per_min / delta_now
    else:
        # Typical insulated reefer box (~0.0018 C/min per C delta)
        k_leak = 0.0018
        warm_now_c_per_min = round(k_leak * delta_now, 4)

    warm_peak_c_per_min = round(k_leak * delta_peak, 4)

    measured_pulldown = pd.get("rate_c_per_min")
    cooling_cap_c_per_min = (
        abs(float(measured_pulldown))
        if (measured_pulldown is not None and float(measured_pulldown) < 0)
        else 0.14
    )

    # Required compressor duty cycle % to hold target temperature
    duty_now_pct = min(100, max(5, round((warm_now_c_per_min / (warm_now_c_per_min + cooling_cap_c_per_min)) * 100)))
    duty_peak_pct = min(100, max(5, round((warm_peak_c_per_min / (warm_peak_c_per_min + cooling_cap_c_per_min)) * 100)))

    # Passive safe runway if compressor stops (minutes to target_max_c)
    if cargo_c >= target_max_c:
        runway_now_min = 0
        runway_peak_min = 0
    else:
        headroom = target_max_c - cargo_c
        runway_now_min = min(999, round(headroom / max(warm_now_c_per_min, 0.002)))
        runway_peak_min = min(999, round(headroom / max(warm_peak_c_per_min, 0.002)))

    # Projected unmitigated chamber drift over next 3h if cooling is not stepped up
    extra_heat_per_min = max(0.0, warm_peak_c_per_min - warm_now_c_per_min)
    projected_chamber_rise_c = round(min(12.0, extra_heat_per_min * 180.0), 2)

    # Recommended setpoint / pre-cool target inside safe band
    band_mid = (target_min_c + target_max_c) / 2.0
    band_span = max(1.0, target_max_c - target_min_c)
    surge_buffer = min(band_span * 0.25, max(0.3, (max(0.0, heat_load_surge_pct) / 100.0) * band_span * 0.35))
    recommended_setpoint_c = round(max(target_min_c + 0.5, band_mid - surge_buffer), 1)
    setpoint_adjust_c = round(recommended_setpoint_c - cargo_c, 1)

    if heat_load_surge_pct >= 12.0:
        severity = "PRE_COOL_RECOMMENDED"
        advisor_action = (
            f"Outside temp peaks at {ambient_peak_c:.1f}°C ({peak_pt['label']}). "
            f"Pre-cool chamber to {recommended_setpoint_c:.1f}°C to absorb +{heat_load_surge_pct:.0f}% heat load."
        )
    elif duty_peak_pct >= 75:
        severity = "HIGH_COOLING_LOAD"
        advisor_action = (
            f"Sustained {ambient_peak_c:.1f}°C ambient requires ~{duty_peak_pct}% compressor duty; "
            f"hold setpoint near {recommended_setpoint_c:.1f}°C."
        )
    else:
        severity = "OPTIMAL"
        advisor_action = (
            f"Ambient {ambient_now_c:.1f}°C → {ambient_peak_c:.1f}°C is well within cooling capacity "
            f"(~{duty_peak_pct}% duty). Maintain {recommended_setpoint_c:.1f}°C."
        )

    return {
        "available": True,
        "source": source,
        "ambient_now_c": round(ambient_now_c, 1),
        "ambient_peak_c": round(ambient_peak_c, 1),
        "peak_in_label": peak_pt["label"],
        "peak_clock_time": peak_pt["clock_time"],
        "heat_load_surge_pct": heat_load_surge_pct,
        "projected_chamber_rise_c": projected_chamber_rise_c,
        "duty_now_pct": duty_now_pct,
        "duty_peak_pct": duty_peak_pct,
        "runway_now_min": runway_now_min,
        "runway_peak_min": runway_peak_min,
        "recommended_setpoint_c": recommended_setpoint_c,
        "setpoint_adjust_c": setpoint_adjust_c,
        "severity": severity,
        "advisor_action": advisor_action,
        "hourly_forecast": hourly_forecast,
    }
