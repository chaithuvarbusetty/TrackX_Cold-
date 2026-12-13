"""
==============================================================================
FILE: trips.py
PURPOSE:
Trip Analytics, Route Replays, and Journey Stoppage Routes for ColdChain CMS.
==============================================================================
"""

from typing import Optional, Dict, Any
from fastapi import APIRouter, HTTPException, Query, Body, Request
from ...core.auth import get_request_user, scope_owner
from ...database.coldchain_db import coldchain_db

trips_router = APIRouter(tags=["Trips"])


@trips_router.get("/api/v1/trips")
async def list_trips(
    request: Request,
    device_id: Optional[str] = Query(None),
    date: Optional[str] = Query(None),
    days: Optional[int] = Query(None),
):
    """Retrieves logged journeys filtered by vehicle, exact date (YYYY-MM-DD), or trailing days."""
    owner = scope_owner(get_request_user(request))
    trips = coldchain_db.get_trips(device_id=device_id, date_str=date, days=days)
    if owner is not None:
        owned_ids = {d["device_id"] for d in coldchain_db.get_devices(owner_username=owner)}
        trips = [t for t in trips if t.get("device_id") in owned_ids]
    return {"trips": trips}


@trips_router.post("/api/v1/trips")
async def create_trip(payload: Dict[str, Any] = Body(...)):
    """Provisions and dispatches a brand new journey manifest for any vehicle."""
    if not payload.get("device_id"):
        raise HTTPException(status_code=400, detail="device_id is required")
    created = coldchain_db.create_trip(payload)
    return {"status": "ok", "trip": created}


@trips_router.put("/api/v1/trips/{trip_id}/complete")
async def complete_trip(trip_id: str):
    """Finalizes an ongoing journey manifest, computing total distance, duration, and MKT."""
    completed = coldchain_db.complete_trip(trip_id)
    if not completed:
        raise HTTPException(status_code=404, detail=f"Trip {trip_id} not found")
    return {"status": "ok", "trip": completed}


@trips_router.get("/api/v1/trips/details/{trip_id}")
async def get_trip_details(trip_id: str):
    """Retrieves comprehensive trip metadata, GPS breadcrumbs, and temperature halts."""
    details = coldchain_db.get_trip_details(trip_id)
    if not details:
        raise HTTPException(status_code=404, detail=f"Trip {trip_id} not found")
    return details


@trips_router.get("/api/v1/trips/daily/{device_id}")
async def get_daily_trips(device_id: str, date: Optional[str] = Query(None)):
    """Retrieves all trip journeys and waypoints for a device on a day to render multi-leg daily route map."""
    resolved_date = date if isinstance(date, str) else None
    legs = coldchain_db.get_daily_trips_for_device(device_id, resolved_date)
    return {"device_id": device_id, "legs": legs}


@trips_router.get("/api/v1/analytics/dock-seal-benchmark")
async def get_dock_seal_benchmark(request: Request):
    """Ranks Top 5 Worst Loading Docks (dwell + temp rise) and Worst-Sealed Vehicles."""
    from ...ai.coldchain_metrics import (
        compute_coldchain_physics_metrics,
        compute_energy_efficiency_metrics,
    )

    owner = scope_owner(get_request_user(request))
    devices = coldchain_db.get_devices(owner_username=owner)
    owned_ids = [d["device_id"] for d in devices]

    worst_docks = []
    if owned_ids:
        ph = ",".join(["?"] * len(owned_ids))
        with coldchain_db.get_connection() as conn:
            dock_rows = conn.execute(
                f"""
                SELECT h.location_name,
                       COUNT(*) AS halt_count,
                       SUM(h.duration_minutes) AS total_dwell_minutes,
                       AVG(COALESCE(h.end_temp_c, 0) - COALESCE(h.start_temp_c, 0)) AS avg_temp_rise_c
                FROM trip_halts h
                JOIN trips t ON t.trip_id = h.trip_id
                WHERE t.device_id IN ({ph})
                GROUP BY h.location_name
                ORDER BY total_dwell_minutes DESC, avg_temp_rise_c DESC
                LIMIT 5
                """,
                tuple(owned_ids),
            ).fetchall()
        worst_docks = [
            {
                "location_name": str(r["location_name"] or "Unknown Checkpoint"),
                "halt_count": int(r["halt_count"] or 0),
                "total_dwell_minutes": int(r["total_dwell_minutes"] or 0),
                "avg_temp_rise_c": round(float(r["avg_temp_rise_c"] or 0.0), 2),
            }
            for r in dock_rows
        ]

    worst_sealed_units = []
    for d in devices:
        dev_id = d["device_id"]
        hist = coldchain_db.get_device_telemetry_history(dev_id, limit=180)
        if not hist:
            continue
        t_min = float(d.get("target_min_c") or 2.0)
        t_max = float(d.get("target_max_c") or 8.0)
        pm = compute_coldchain_physics_metrics(
            hist, target_min_c=t_min, target_max_c=t_max, cargo_type=d.get("cargo_type")
        )
        f_mode = str(d.get("fuel_mode") or "DIESEL_LPH")
        f_rate = float(d["fuel_rate"]) if d.get("fuel_rate") is not None else 2.5
        tariff = float(d["tariff_inr"]) if d.get("tariff_inr") is not None else 95.0
        ee = compute_energy_efficiency_metrics(
            hist,
            physics_metrics=pm,
            fuel_mode=f_mode,
            rated_power_kw=f_rate if f_mode == "ELECTRIC_KWH" else 3.5,
            energy_tariff_inr=tariff if f_mode == "ELECTRIC_KWH" else 9.5,
            diesel_lph=f_rate if f_mode == "DIESEL_LPH" else 2.5,
            diesel_price_inr=tariff if f_mode == "DIESEL_LPH" else 95.0,
        )
        worst_sealed_units.append({
            "device_id": dev_id,
            "vehicle_name": d.get("vehicle_name", dev_id),
            "insulation_leak_index": pm.get("insulation_leak_index"),
            "insulation_status": pm.get("insulation_status"),
            "seal_drift_penalty_pct": ee.get("seal_drift_penalty_pct", 0.0) if ee.get("available") else 0.0,
            "duty_cycle_pct": ee.get("duty_cycle_pct") if ee.get("available") else None,
            "estimated_waste_inr": ee.get("estimated_waste_inr", 0.0) if ee.get("available") else 0.0,
        })

    worst_sealed_units.sort(
        key=lambda x: (x["insulation_leak_index"] is None, -(x["insulation_leak_index"] or 0.0))
    )
    return {
        "worst_docks": worst_docks,
        "worst_sealed_units": worst_sealed_units[:5],
    }


@trips_router.get("/api/v1/analytics/roi")
async def get_analytics_roi(request: Request, days: int = Query(7, ge=1, le=90)):
    """Aggregates fleet-wide cooling cost, waste, SLA in-range %, carbon CO2e, docks, and priority actions."""
    import time
    from ...ai.coldchain_metrics import (
        compute_coldchain_physics_metrics,
        compute_energy_efficiency_metrics,
    )

    owner = scope_owner(get_request_user(request))
    devices = coldchain_db.get_devices(owner_username=owner)
    owned_ids = [d["device_id"] for d in devices]
    now_ms = int(time.time() * 1000)
    from_ms = now_ms - days * 86400 * 1000

    vehicles_out = []
    actions = []

    for d in devices:
        dev_id = d["device_id"]
        hist = coldchain_db.get_device_telemetry_history(dev_id, limit=2500, from_ms=from_ms)
        if not hist:
            # Fallback to latest stored window so historical demo devices still report cleanly
            hist = coldchain_db.get_device_telemetry_history(dev_id, limit=180)
        if not hist:
            continue

        t_min = float(d.get("target_min_c") if d.get("target_min_c") is not None else 2.0)
        t_max = float(d.get("target_max_c") if d.get("target_max_c") is not None else 8.0)
        pm = compute_coldchain_physics_metrics(
            hist, target_min_c=t_min, target_max_c=t_max, cargo_type=d.get("cargo_type")
        )
        f_mode = str(d.get("fuel_mode") or "DIESEL_LPH")
        f_rate = float(d["fuel_rate"]) if d.get("fuel_rate") is not None else 2.5
        tariff = float(d["tariff_inr"]) if d.get("tariff_inr") is not None else 95.0
        ee = compute_energy_efficiency_metrics(
            hist,
            physics_metrics=pm,
            fuel_mode=f_mode,
            rated_power_kw=f_rate if f_mode == "ELECTRIC_KWH" else 3.5,
            energy_tariff_inr=tariff if f_mode == "ELECTRIC_KWH" else 9.5,
            diesel_lph=f_rate if f_mode == "DIESEL_LPH" else 2.5,
            diesel_price_inr=tariff if f_mode == "DIESEL_LPH" else 95.0,
        )

        temps = [float(r["cargo_temp_c"]) for r in hist if r.get("cargo_temp_c") is not None]
        in_range_pct = (
            round((sum(1 for t in temps if t_min <= t <= t_max) / len(temps)) * 100.0, 1)
            if temps
            else 100.0
        )

        monitored_hrs = round(float(ee.get("monitored_minutes") or 0.0) / 60.0, 2)
        cooling_hrs = round(float(ee.get("active_cooling_minutes") or 0.0) / 60.0, 2)
        total_cost = float(ee.get("total_energy_cost_inr") or 0.0)
        waste_cost = float(ee.get("estimated_waste_inr") or 0.0)
        waste_pct = round((waste_cost / total_cost) * 100.0, 1) if total_cost > 0 else 0.0
        energy = "electric" if f_mode == "ELECTRIC_KWH" else "diesel"
        co2_factor = 0.82 if energy == "electric" else 2.68
        co2_kg = round(cooling_hrs * f_rate * co2_factor, 2)
        leak_idx = pm.get("insulation_leak_index")

        vehicles_out.append({
            "id": dev_id,
            "name": d.get("vehicle_name", dev_id),
            "energy": energy,
            "monitoredHrs": monitored_hrs,
            "coolingHrs": cooling_hrs,
            "ratePerHr": f_rate,
            "tariffInr": tariff,
            "wastePct": waste_pct,
            "inRangePct": in_range_pct,
            "leakIndex": leak_idx,
            "co2Kg": co2_kg,
        })

        if leak_idx is not None and float(leak_idx) > 2.5:
            actions.append({
                "target": dev_id,
                "problem": "Door seal leaking",
                "fix": "Inspect rear door gasket",
                "priority": "High",
            })
        elif float(ee.get("door_open_minutes") or 0.0) >= 15.0:
            actions.append({
                "target": dev_id,
                "problem": f"High door-open dwell ({float(ee.get('door_open_minutes')):.0f}m)",
                "fix": "Enforce rapid loading bay closure",
                "priority": "Medium",
            })

    docks_out = []
    if owned_ids:
        ph = ",".join(["?"] * len(owned_ids))
        with coldchain_db.get_connection() as conn:
            dock_rows = conn.execute(
                f"""
                SELECT h.location_name,
                       COUNT(*) AS halt_count,
                       AVG(h.duration_minutes) AS avg_dwell_min,
                       AVG(COALESCE(h.end_temp_c, 0) - COALESCE(h.start_temp_c, 0)) AS avg_temp_rise_c,
                       SUM(CASE WHEN COALESCE(h.end_temp_c, 0) > COALESCE(h.start_temp_c, 0) + 0.5 THEN 1 ELSE 0 END) AS breaches
                FROM trip_halts h
                JOIN trips t ON t.trip_id = h.trip_id
                WHERE t.device_id IN ({ph})
                GROUP BY h.location_name
                ORDER BY breaches DESC, avg_dwell_min DESC
                LIMIT 5
                """,
                tuple(owned_ids),
            ).fetchall()
        for r in dock_rows:
            d_item = {
                "name": str(r["location_name"] or "Checkpoint"),
                "avgDwellMin": round(float(r["avg_dwell_min"] or 0.0), 1),
                "tempRiseC": round(float(r["avg_temp_rise_c"] or 0.0), 1),
                "breaches": int(r["breaches"] or 0),
                "haltCount": int(r["halt_count"] or 0),
            }
            docks_out.append(d_item)
            if d_item["avgDwellMin"] >= 10.0 and d_item["tempRiseC"] > 0.5:
                actions.append({
                    "target": d_item["name"],
                    "problem": "Long loading wait",
                    "fix": "Stage goods before the truck arrives",
                    "priority": "High",
                })

    # Include active high/critical hardware alerts (e.g. Low Battery / Compressor Fault)
    active_alerts = [
        a for a in coldchain_db.get_alerts(status="Active")
        if (owner is None or a.get("device_id") in set(owned_ids))
    ]
    for a in active_alerts[:4]:
        if a.get("alert_type") in ("Low Battery", "Compressor Fault", "Early Spoilage Risk"):
            actions.append({
                "target": a.get("device_id", "Unit"),
                "problem": str(a.get("alert_type")),
                "fix": str(a.get("ai_analysis") or a.get("message") or "Inspect vehicle"),
                "priority": "High" if a.get("severity") == "CRITICAL" else "Medium",
            })

    return {
        "periodLabel": f"Last {days} days",
        "isSample": False,
        "vehicles": vehicles_out,
        "docks": docks_out,
        "actions": actions[:6],
    }
