"""
==============================================================================
FILE: ai.py
PURPOSE:
Interactive Telemetry Simulator Controls, Dual-Layer AI Predictions,
and SQLite Query Diagnostics & Benchmark Routes for ColdChain CMS.
==============================================================================
"""

import os
import time
from typing import Dict, Any, Optional, List
from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import JSONResponse

from pydantic import BaseModel
from ...core.auth import get_request_user, scope_owner
from ...ai.adapter import evaluate_history_with_phase2
from ...ai.ai_engine import AIEngine
from ...database.coldchain_db import coldchain_db
from ...ml.temp_predictor import get_model_status, train_and_save_model
from ...services.coldchain_engine import coldchain_engine

ai_router = APIRouter(tags=["AI & Simulation"])


class FeedbackPayload(BaseModel):
    prediction_id: str
    label: str
    operator_id: str = "operator"
    notes: str = ""


@ai_router.post("/api/v1/simulate/action")
async def handle_simulation_action(payload: Dict[str, Any], request: Request):
    """
    Executes live simulation scenarios:
    DOOR_BREACH, COMPRESSOR_FAULT, SIGNAL_DROP, RESTORE_NORMAL, PAUSE_STREAM, RESUME_STREAM, step.
    """
    user = get_request_user(request)
    owner = scope_owner(user)
    action = payload.get("action")
    device_id = str(payload.get("device_id") or "").strip()
    if not action:
        raise HTTPException(status_code=400, detail="action parameter is required")

    if str(action) in ("pause", "resume", "PAUSE_STREAM", "RESUME_STREAM"):
        if not user or user.get("role") != "admin":
            raise HTTPException(status_code=403, detail="Admin role required to pause/resume global stream")
    else:
        if not device_id:
            raise HTTPException(status_code=400, detail="device_id is required")
        dev = coldchain_db.get_device(device_id)
        if not dev:
            raise HTTPException(status_code=404, detail="Device not found")
        if owner is not None and dev.get("owner_username") != owner:
            raise HTTPException(status_code=403, detail="Not authorized to simulate actions on this device")

    try:
        result = coldchain_engine.perform_action(device_id or "GW-001", str(action))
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


@ai_router.get("/api/v1/ai/model/status")
async def get_ai_model_status():
    """Returns ML temperature predictor training metadata and per-horizon MAE metrics."""
    return get_model_status()


@ai_router.post("/api/v1/ai/model/retrain")
async def retrain_ai_model(request: Request, include_simulated: bool = Query(True)):
    """Retrains the multi-horizon ML temperature predictor (Admin only)."""
    user = get_request_user(request)
    if not user or user.get("role") != "admin":
        raise HTTPException(status_code=403, detail="Admin role required to retrain models")
    try:
        return train_and_save_model(include_simulated=include_simulated)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@ai_router.post("/api/v1/ai/feedback")
async def submit_ai_feedback(payload: FeedbackPayload):
    """Records operator confirmation/false-alarm feedback into Phase 2 closed-loop MLOps store."""
    try:
        return AIEngine.record_feedback(
            prediction_id=payload.prediction_id,
            label=payload.label,
            operator_id=payload.operator_id,
            notes=payload.notes,
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@ai_router.get("/api/v1/ai/mlops/health")
async def get_ai_mlops_health(days: int = Query(7, ge=1, le=90)):
    """Returns Phase 2 MLOps health: prediction counts, feedback stats, and drift monitor."""
    return AIEngine.get_mlops_health(days=days)


SANDBOX_BOX_LIMITS = {
    "vaccine": (2.0, 8.0),
    "antibiotic_suspension": (2.0, 8.0),
    "leafy_vegetables": (0.0, 2.0),
    "tomato_ripe": (8.0, 10.0),
    "fresh_meat": (0.0, 4.0),
    "frozen_food": (-25.0, -18.0),
    "beverages": (4.0, 8.0),
}


@ai_router.get("/api/v1/ai/sandbox/csv-test")
async def test_csv_in_ui(
    box_name: str = Query("vaccine"),
    scenario: str = Query("excursion"),
):
    """Evaluates a window from cold_box_test.csv without touching PostgreSQL."""
    import pandas as pd
    from ...services.coldchain_engine import compute_thermal_forecast

    base_dir = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
    xl_path = os.path.join(base_dir, "cold_box_test_xl.csv")
    csv_path = xl_path if os.path.exists(xl_path) else os.path.join(base_dir, "cold_box_test.csv")
    if not os.path.exists(csv_path):
        raise HTTPException(status_code=404, detail="cold_box_test_xl.csv / cold_box_test.csv not found in project root")

    df = pd.read_csv(csv_path, parse_dates=["timestamp"])
    boxes = sorted(df["box_name"].dropna().unique().tolist())
    chosen = box_name if box_name in boxes else boxes[0]
    g = df[df["box_name"] == chosen].sort_values("timestamp").reset_index(drop=True)
    if g.empty:
        raise HTTPException(status_code=404, detail=f"No rows found for {chosen}")

    end_idx = len(g) - 1
    if scenario == "door_open":
        matches = g.index[g["door_open"] == 1].tolist()
        if matches:
            end_idx = max(20, matches[min(len(matches) - 1, len(matches) // 2)])
    elif scenario == "power_fault":
        matches = g.index[g["power_fault"] == 1].tolist()
        if matches:
            end_idx = max(20, matches[min(len(matches) - 1, len(matches) // 2)] + 2)
            end_idx = min(end_idx, len(g) - 1)
    elif scenario == "excursion":
        matches = g.index[g["excursion"] == 1].tolist()
        if matches:
            end_idx = max(20, matches[min(len(matches) - 1, len(matches) // 2)])

    start_idx = max(0, end_idx - 287)  # ~24h at 5-min steps
    win = g.iloc[start_idx : end_idx + 1]
    t_min, t_max = SANDBOX_BOX_LIMITS.get(chosen, (2.0, 8.0))
    if "target_min_c" in win.columns and pd.notna(win["target_min_c"].iloc[0]):
        t_min = float(win["target_min_c"].iloc[0])
    if "target_max_c" in win.columns and pd.notna(win["target_max_c"].iloc[0]):
        t_max = float(win["target_max_c"].iloc[0])

    def _opt_float(row_obj, col_name, default_val=None):
        if col_name in row_obj and pd.notna(row_obj[col_name]):
            return float(row_obj[col_name])
        return default_val

    history = []
    for _, row in win.iterrows():
        ts_ms = int(row["timestamp"].timestamp() * 1000)
        comp_active = (
            bool(int(row["compressor_active"]))
            if ("compressor_active" in row and pd.notna(row["compressor_active"]))
            else int(row["power_fault"]) == 0
        )
        history.append({
            "device_id": f"CSV-{chosen}",
            "recorded_at_ms": ts_ms,
            "cargo_temp_c": float(row["temperature"]),
            "ambient_temp_c": _opt_float(row, "ambient_temp_c", 32.0),
            "humidity_pct": _opt_float(row, "humidity_pct"),
            "co2_ppm": _opt_float(row, "co2_ppm"),
            "voc_rel": _opt_float(row, "voc_rel"),
            "pm25": _opt_float(row, "pm25"),
            "door_status": "OPEN" if int(row["door_open"]) == 1 else "SEALED",
            "compressor_active": comp_active,
            "speed_kmh": _opt_float(row, "speed_kmh", 0.0),
            "lat": _opt_float(row, "lat", 17.439),
            "lng": _opt_float(row, "lng", 78.365),
        })

    samples = [
        {
            "recorded_at_ms": p["recorded_at_ms"],
            "cargo_temp_c": p["cargo_temp_c"],
            "ambient_temp_c": p["ambient_temp_c"],
            "door_status": p["door_status"],
            "compressor_active": p["compressor_active"],
        }
        for p in history[-60:]
    ]
    forecast = compute_thermal_forecast(samples, t_min, t_max)

    buckets: Dict[int, List[float]] = {}
    valid_temps: List[float] = []
    door_open_events = 0
    excursion_packets = 0
    for p in history:
        if p["door_status"] == "OPEN":
            door_open_events += 1
        val = float(p["cargo_temp_c"])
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

    phase2 = evaluate_history_with_phase2(
        f"CSV-{chosen}",
        history,
        dev={"device_id": f"CSV-{chosen}", "target_min_c": t_min, "target_max_c": t_max, "cargo_type": chosen},
        log_prediction=False,
    )

    return {
        "csv_file": os.path.basename(csv_path),
        "box_name": chosen,
        "available_boxes": boxes,
        "target_min_c": t_min,
        "target_max_c": t_max,
        "temperature_forecast": forecast,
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
        "phase2": phase2,
    }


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
        history = coldchain_db.get_device_telemetry_history(device_id, limit=180)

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
    forecast = compute_thermal_forecast(samples[-180:], t_min, t_max)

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

    phase2 = evaluate_history_with_phase2(
        device_id,
        history,
        dev=dev,
        log_prediction=(from_ms is None and to_ms is None),
    )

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
        "phase2": phase2,
    }
