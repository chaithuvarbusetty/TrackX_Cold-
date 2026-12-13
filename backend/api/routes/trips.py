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


@trips_router.get("/api/v1/trips/details/{trip_id}/smoothed")
async def get_smoothed_trip_path(
    trip_id: str,
    tolerance_m: float = Query(25.0, ge=5.0, le=200.0),
):
    """Returns GPS-smoothed & outlier-cleaned waypoints for a trip."""
    from ...services.path_optimizer import smooth_trip_waypoints

    details = coldchain_db.get_trip_details(trip_id)
    if not details:
        raise HTTPException(status_code=404, detail=f"Trip {trip_id} not found")
    smoothed = smooth_trip_waypoints(
        details.get("waypoints") or [],
        tolerance_m=tolerance_m,
        snap_roads=True,
        cache_key=trip_id,
    )
    return {
        "trip_id": trip_id,
        "tolerance_m": tolerance_m,
        **smoothed,
    }


@trips_router.post("/api/v1/routes/optimize")
async def optimize_delivery_route(
    request: Request,
    payload: Dict[str, Any] = Body(default={}),
):
    """
    Computes thermally-aware Nearest-Neighbor + 2-Opt multi-stop delivery order.
    Uses payload origin/stops if provided, or falls back to the selected device + geofences.
    """
    from ...services.path_optimizer import optimize_multi_stop_route

    owner = scope_owner(get_request_user(request))
    device_id = payload.get("device_id")

    origin = payload.get("origin")
    if not origin:
        devices = coldchain_db.get_devices(owner_username=owner)
        target_dev = next((d for d in devices if d["device_id"] == device_id), devices[0] if devices else None)
        if target_dev and target_dev.get("lat") and target_dev.get("lng"):
            origin = {
                "name": target_dev.get("vehicle_name") or target_dev["device_id"],
                "lat": float(target_dev["lat"]),
                "lng": float(target_dev["lng"]),
            }
        else:
            origin = {"name": "Hyderabad Cold Hub", "lat": 17.4483, "lng": 78.3915}

    stops = payload.get("stops")
    if not stops:
        geofences = coldchain_db.get_geofences(owner_username=owner) if hasattr(coldchain_db, "get_geofences") else []
        stops = []
        for idx, gf in enumerate(geofences):
            if gf.get("center_lat") is not None and gf.get("center_lng") is not None:
                stops.append({
                    "id": gf.get("id") or f"GF-{idx+1}",
                    "name": gf.get("name") or f"Stop {idx+1}",
                    "lat": float(gf["center_lat"]),
                    "lng": float(gf["center_lng"]),
                    "urgency_score": 1.0 if "vaccine" in str(gf.get("name", "")).lower() else 0.0,
                })

    if len(stops) < 2:
        # Clean fallback stops around Hyderabad corridor if user has < 2 geofences saved
        stops = [
            {"id": "STOP-1", "name": "Kompally Cold Hub", "lat": 17.5376, "lng": 78.4855, "urgency_score": 0.4},
            {"id": "STOP-2", "name": "Uppal Pharma Depot", "lat": 17.3984, "lng": 78.5583, "urgency_score": 1.2},
            {"id": "STOP-3", "name": "Shamshabad Airport Cargo", "lat": 17.2403, "lng": 78.4294, "urgency_score": 0.8},
            {"id": "STOP-4", "name": "Patancheru Dairy Dock", "lat": 17.5326, "lng": 78.2648, "urgency_score": 0.2},
        ]

    avg_speed = float(payload.get("avg_speed_kmh") or 35.0)
    cost_per_hr = float(payload.get("cooling_cost_per_hr_inr") or 180.0)
    return optimize_multi_stop_route(
        origin=origin,
        stops=stops,
        avg_speed_kmh=avg_speed,
        cooling_cost_per_hr_inr=cost_per_hr,
    )


@trips_router.get("/api/v1/trips/report-pdf")
async def export_trips_pdf_report(
    request: Request,
    device_id: str = Query(...),
    from_date: Optional[str] = Query(None),
    to_date: Optional[str] = Query(None),
):
    """Generates a downloadable PDF Trip & Fuel Cost Report for a device over [from_date, to_date]."""
    from fastapi.responses import Response
    from ...ai.coldchain_metrics import (
        compute_coldchain_physics_metrics,
        compute_energy_efficiency_metrics,
    )
    from ...services.pdf_report import build_coldchain_trip_pdf

    owner = scope_owner(get_request_user(request))
    dev = coldchain_db.get_device(device_id)
    if not dev:
        raise HTTPException(status_code=404, detail=f"Device {device_id} not found")
    if owner is not None and dev.get("owner_username") != owner:
        raise HTTPException(status_code=403, detail="Access denied")

    all_trips = coldchain_db.get_trips(device_id=device_id, days=90)
    filtered = []
    for t in all_trips:
        d_str = str(t.get("start_time") or "")[:10]
        if from_date and d_str and d_str < from_date:
            continue
        if to_date and d_str and d_str > to_date:
            continue
        filtered.append(t)

    t_min = float(dev.get("target_min_c") or 2.0)
    t_max = float(dev.get("target_max_c") or 8.0)
    f_mode = str(dev.get("fuel_mode") or "DIESEL_LPH")
    f_rate = float(dev.get("fuel_rate") or 2.5)
    tariff = float(dev.get("tariff_inr") or 95.0)
    cargo = dev.get("cargo_type")

    hist = coldchain_db.get_device_telemetry_history(device_id, limit=500)
    if from_date or to_date:
        hist_filtered = [
            h for h in hist
            if (not from_date or str(h.get("timestamp") or "")[:10] >= from_date)
            and (not to_date or str(h.get("timestamp") or "")[:10] <= to_date)
        ]
        if hist_filtered:
            hist = hist_filtered

    pm = compute_coldchain_physics_metrics(hist, target_min_c=t_min, target_max_c=t_max, cargo_type=cargo)
    ee = compute_energy_efficiency_metrics(
        history=hist,
        physics_metrics=pm,
        fuel_mode=f_mode,
        rated_power_kw=f_rate if f_mode == "ELECTRIC_KWH" else 3.5,
        energy_tariff_inr=tariff if f_mode == "ELECTRIC_KWH" else 9.5,
        diesel_lph=f_rate if f_mode == "DIESEL_LPH" else 2.5,
        diesel_price_inr=tariff if f_mode == "DIESEL_LPH" else 95.0,
    )

    total_dist = sum(float(t.get("total_distance_km") or 0.0) for t in filtered)
    total_cost = float(ee.get("total_energy_cost_inr") or 0.0)
    total_waste = float(ee.get("estimated_waste_inr") or 0.0)
    mkts = [float(t["mkt_temp_c"]) for t in filtered if t.get("mkt_temp_c") is not None]
    avg_mkt = round(sum(mkts) / len(mkts), 1) if mkts else None
    valid_temps = [float(h["cargo_temp_c"]) for h in hist if h.get("cargo_temp_c") is not None]
    in_band_pct = (
        round(sum(1 for x in valid_temps if t_min <= x <= t_max) / len(valid_temps) * 100.0, 1)
        if valid_temps
        else 100.0
    )

    trip_rows: list[Dict[str, Any]] = []
    total_dur = sum(max(1.0, float(t.get("duration_minutes") or 1.0)) for t in filtered)
    for t in filtered:
        share = max(1.0, float(t.get("duration_minutes") or 1.0)) / max(1.0, total_dur)
        trip_rows.append({
            "trip_id": t.get("trip_id"),
            "date": str(t.get("start_time") or "")[:10] or "--",
            "route": f"{t.get('origin') or 'Origin'} -> {t.get('destination') or 'Dest'}",
            "distance_km": float(t.get("total_distance_km") or 0.0),
            "mkt_temp_c": t.get("mkt_temp_c"),
            "min_temp_c": t.get("min_temp_c"),
            "max_temp_c": t.get("max_temp_c"),
            "halts_count": int(t.get("halts_count") or 0),
            "fuel_cost_inr": round(total_cost * share, 2),
            "waste_cost_inr": round(total_waste * share, 2),
        })

    f_lbl = from_date or (trip_rows[-1]["date"] if trip_rows else "All")
    t_lbl = to_date or (trip_rows[0]["date"] if trip_rows else "Today")
    pdf_bytes = build_coldchain_trip_pdf(
        device=dev,
        from_date=f_lbl,
        to_date=t_lbl,
        trip_rows=trip_rows,
        summary={
            "trip_count": len(filtered),
            "total_distance_km": round(total_dist, 2),
            "in_band_pct": in_band_pct,
            "avg_mkt_c": avg_mkt,
            "total_cost_inr": round(total_cost, 2),
            "total_waste_inr": round(total_waste, 2),
            "total_usage_label": ee.get("usage_label") or "0.0 L",
        },
    )
    fname = f"ColdChain_Report_{device_id}_{f_lbl}_to_{t_lbl}.pdf".replace(" ", "_")
    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="{fname}"'},
    )
