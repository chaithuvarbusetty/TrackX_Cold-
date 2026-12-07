"""
==============================================================================
FILE: ai.py
PURPOSE:
Interactive Telemetry Simulator Controls, Dual-Layer AI Predictions,
and SQLite Query Diagnostics & Benchmark Routes for ColdChain CMS.
==============================================================================
"""

import time
from typing import Dict, Any, Optional, List
from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import JSONResponse

from ...database.coldchain_db import coldchain_db
from ...services.coldchain_engine import coldchain_engine

ai_router = APIRouter(tags=["AI & Simulation"])


@ai_router.post("/api/v1/simulate/action")
async def handle_simulation_action(payload: Dict[str, Any]):
    """
    Executes live simulation scenarios:
    DOOR_BREACH, COMPRESSOR_FAULT, SIGNAL_DROP, RESTORE_NORMAL, PAUSE_STREAM, RESUME_STREAM, step.
    """
    action = payload.get("action")
    device_id = payload.get("device_id") or "GW-001"
    if not action:
        raise HTTPException(status_code=400, detail="action parameter is required")

    try:
        result = coldchain_engine.perform_action(str(device_id), str(action))
        return result
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))


@ai_router.get("/api/v1/db/diagnostics")
async def get_database_diagnostics():
    """Retrieves SQLite WAL configuration, table telemetry counts, and indexing metrics."""
    return coldchain_db.get_diagnostics()


@ai_router.post("/api/v1/db/benchmark")
async def run_live_database_benchmark():
    """Executes live query performance benchmarks comparing raw scans against materialized hot state."""
    coldchain_db.run_live_benchmark()
    return coldchain_db.get_diagnostics()


# --- BACKWARD COMPATIBILITY AI ROUTES ---
@ai_router.get("/api/v1/ai/{device_id}/latest")
@ai_router.get("/{device_id}/latest")
async def get_ai_latest_insights(
    device_id: str,
    from_ms: Optional[int] = Query(None),
    to_ms: Optional[int] = Query(None),
):
    """Retrieves AI thermal risk, root-cause, and hourly envelope for live or historical date windows."""
    dev = coldchain_db.get_device(device_id)
    t_min = float(dev["target_min_c"]) if dev else 2.0
    t_max = float(dev["target_max_c"]) if dev else 8.0

    if from_ms is not None or to_ms is not None:
        history = coldchain_db.get_device_telemetry_history(
            device_id, limit=1500, from_ms=from_ms, to_ms=to_ms
        )
    else:
        pkt = coldchain_db.get_latest_packet(device_id)
        if not pkt:
            raise HTTPException(status_code=404, detail="Device telemetry not found")
        history = coldchain_db.get_device_telemetry_history(device_id, limit=30)

    samples = [
        {
            "recorded_at_ms": p["recorded_at_ms"],
            "cargo_temp_c": p["cargo_temp_c"],
            "ambient_temp_c": p.get("ambient_temp_c"),
            "door_status": p.get("door_status"),
            "compressor_active": p.get("compressor_active"),
        }
        for p in history
    ]
    from ...services.coldchain_engine import compute_thermal_forecast
    forecast = compute_thermal_forecast(samples[-60:], t_min, t_max)

    # Build hourly envelope for the selected window
    buckets: Dict[int, List[float]] = {}
    valid_temps: List[float] = []
    door_open_events = 0
    excursion_packets = 0
    for p in history:
        if str(p.get("door_status", "")).upper() == "OPEN":
            door_open_events += 1
        c_temp = p.get("cargo_temp_c")
        if c_temp is not None:
            val = float(c_temp)
            valid_temps.append(val)
            if val > t_max or val < t_min:
                excursion_packets += 1
            hr_bucket = int(p["recorded_at_ms"] // 3600000)
            buckets.setdefault(hr_bucket, []).append(val)

    hourly_trend = []
    for hr_bucket in sorted(buckets.keys()):
        vals = buckets[hr_bucket]
        tm = time.localtime(hr_bucket * 3600)
        hourly_trend.append({
            "label": f"{tm.tm_hour:02d}:00",
            "avg_temp_c": round(sum(vals) / len(vals), 2),
            "min_temp_c": round(min(vals), 2),
            "max_temp_c": round(max(vals), 2),
            "readings_count": len(vals),
        })

    return {
        "device_id": device_id,
        "temperature_forecast": forecast,
        "risk_level": forecast["risk_level"],
        "excursion_risk_pct": forecast["excursion_risk_pct"],
        "minutes_to_breach": forecast.get("minutes_to_breach"),
        "root_cause": forecast.get("root_cause"),
        "contributing_factors": forecast.get("contributing_factors", []),
        "recent_temps": [round(t, 2) for t in valid_temps[-20:]],
        "hourly_trend": hourly_trend,
        "window_summary": {
            "packet_count": len(history),
            "min_temp_c": round(min(valid_temps), 2) if valid_temps else None,
            "max_temp_c": round(max(valid_temps), 2) if valid_temps else None,
            "avg_temp_c": round(sum(valid_temps) / len(valid_temps), 2) if valid_temps else None,
            "door_open_events": door_open_events,
            "excursion_packets": excursion_packets,
        },
    }
