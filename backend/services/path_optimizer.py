"""
Cold-Chain Path Optimization Service:
  1. GPS Breadcrumb Path Smoothing (Kinematic Outlier Filter + Thermal-Preserving Douglas-Peucker)
  2. Multi-Stop Cold-Chain Route & FEFO Optimizer (Thermal-Weighted Nearest-Neighbor + 2-Opt)
"""

from __future__ import annotations

import json
import urllib.request
from datetime import datetime
from typing import Any, Dict, List, Optional, Tuple

from ..geofencing.geometry import distance_to_segment_m, haversine_distance_m

# In-memory cache: {(trip_id_or_hash, count): road_snapped_coords}
_OSRM_SNAP_CACHE: Dict[str, List[Dict[str, Any]]] = {}


def _parse_ts_sec(ts_val: Any) -> Optional[float]:
    if ts_val is None:
        return None
    try:
        return datetime.fromisoformat(str(ts_val).replace("Z", "+00:00")).timestamp()
    except Exception:
        return None


def _total_path_km(points: List[Dict[str, Any]]) -> float:
    if len(points) < 2:
        return 0.0
    total_m = 0.0
    for i in range(1, len(points)):
        total_m += haversine_distance_m(
            float(points[i - 1]["lat"]),
            float(points[i - 1]["lng"]),
            float(points[i]["lat"]),
            float(points[i]["lng"]),
        )
    return round(total_m / 1000.0, 2)


def _douglas_peucker_indices(
    points: List[Dict[str, Any]],
    start_idx: int,
    end_idx: int,
    tolerance_m: float,
    keep: List[bool],
) -> None:
    if end_idx <= start_idx + 1:
        return
    a_lat = float(points[start_idx]["lat"])
    a_lng = float(points[start_idx]["lng"])
    b_lat = float(points[end_idx]["lat"])
    b_lng = float(points[end_idx]["lng"])

    max_dist = -1.0
    farthest_idx = -1
    for i in range(start_idx + 1, end_idx):
        d = distance_to_segment_m(
            float(points[i]["lat"]),
            float(points[i]["lng"]),
            a_lat,
            a_lng,
            b_lat,
            b_lng,
        )
        if d > max_dist:
            max_dist = d
            farthest_idx = i

    if max_dist > tolerance_m and farthest_idx != -1:
        keep[farthest_idx] = True
        _douglas_peucker_indices(points, start_idx, farthest_idx, tolerance_m, keep)
        _douglas_peucker_indices(points, farthest_idx, end_idx, tolerance_m, keep)


def snap_waypoints_to_roads(
    waypoints: List[Dict[str, Any]],
    cache_key: Optional[str] = None,
) -> Optional[List[Dict[str, Any]]]:
    """
    Snaps GPS breadcrumbs onto OpenStreetMap road curves via OSRM /match/v1/driving.
    Returns dense road-following waypoints with preserved thermal/time metadata, or None if offline.
    """
    if len(waypoints) < 2:
        return None
    full_key = f"{cache_key}:{len(waypoints)}" if cache_key else None
    if full_key and full_key in _OSRM_SNAP_CACHE:
        return _OSRM_SNAP_CACHE[full_key]

    # Deduplicate/thin to >= 80m spacing so divided-highway opposite-lane points never force U-turn loops
    deduped: List[Dict[str, Any]] = [waypoints[0]]
    for w in waypoints[1:]:
        if haversine_distance_m(float(deduped[-1]["lat"]), float(deduped[-1]["lng"]), float(w["lat"]), float(w["lng"])) >= 80.0:
            deduped.append(w)
    if haversine_distance_m(float(deduped[-1]["lat"]), float(deduped[-1]["lng"]), float(waypoints[-1]["lat"]), float(waypoints[-1]["lng"])) >= 10.0:
        deduped.append(waypoints[-1])
    if len(deduped) < 2:
        return None

    snapped_all: List[Dict[str, Any]] = []
    chunk_size = 50
    step = chunk_size - 1  # 1-point overlap to keep continuity across chunks

    for start in range(0, len(deduped), step):
        chunk = deduped[start : start + chunk_size]
        if len(chunk) < 2:
            break
        coords_str = ";".join(f"{float(w['lng']):.6f},{float(w['lat']):.6f}" for w in chunk)
        radii_str = ";".join("35" for _ in chunk)
        match_url = (
            f"https://router.project-osrm.org/match/v1/driving/{coords_str}"
            f"?overview=full&geometries=geojson&gaps=ignore&tidy=true&radiuses={radii_str}"
        )
        chunk_pts: List[Tuple[float, float]] = []
        try:
            req = urllib.request.Request(match_url, headers={"User-Agent": "ColdChain-TracX/2.0"})
            with urllib.request.urlopen(req, timeout=6.0) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            for m in data.get("matchings") or []:
                for lng_v, lat_v in (m.get("geometry") or {}).get("coordinates") or []:
                    chunk_pts.append((float(lat_v), float(lng_v)))
        except Exception:
            chunk_pts = []

        if not chunk_pts:
            # Keep clean original breadcrumbs for this chunk instead of forcing /route U-turns
            chunk_pts = [(float(w["lat"]), float(w["lng"])) for w in chunk]

        # Map metadata (temp, speed, timestamp) proportionally from chunk endpoints
        n_out = len(chunk_pts)
        n_in = len(chunk)
        for idx, (lat_v, lng_v) in enumerate(chunk_pts):
            if start > 0 and idx == 0:
                continue  # skip overlap duplicate
            src_idx = min(n_in - 1, int(round((idx / max(1, n_out - 1)) * (n_in - 1))))
            src = chunk[src_idx]
            snapped_all.append({
                "lat": round(lat_v, 6),
                "lng": round(lng_v, 6),
                "speed_kmh": src.get("speed_kmh", 0.0),
                "heading_deg": src.get("heading_deg", 0.0),
                "cargo_temp_c": src.get("cargo_temp_c"),
                "timestamp": src.get("timestamp"),
            })

    if len(snapped_all) < 2:
        return None
    if full_key:
        _OSRM_SNAP_CACHE[full_key] = snapped_all
    return snapped_all


def smooth_trip_waypoints(
    waypoints: List[Dict[str, Any]],
    tolerance_m: float = 25.0,
    snap_roads: bool = True,
    cache_key: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Cleans noisy GPS breadcrumbs in two stages:
      1. Rejects (0,0) coordinates and impossible kinematic teleport jumps (>300m & >140 km/h).
      2. Runs Douglas-Peucker simplification while pinning thermal-change points (>=0.5C delta)
         so temperature excursion inflection points are never simplified away.
    """
    raw_count = len(waypoints or [])
    if raw_count == 0:
        return {
            "smoothed_waypoints": [],
            "raw_count": 0,
            "smoothed_count": 0,
            "outliers_removed": 0,
            "compression_pct": 0.0,
            "raw_distance_km": 0.0,
            "smoothed_distance_km": 0.0,
        }

    # Stage 1: Valid coords + kinematic outlier filter
    cleaned: List[Dict[str, Any]] = []
    outliers_removed = 0
    for wp in waypoints:
        try:
            lat = float(wp.get("lat"))
            lng = float(wp.get("lng"))
        except (TypeError, ValueError):
            outliers_removed += 1
            continue
        if abs(lat) < 1e-5 and abs(lng) < 1e-5:
            outliers_removed += 1
            continue

        if cleaned:
            prev = cleaned[-1]
            d_m = haversine_distance_m(float(prev["lat"]), float(prev["lng"]), lat, lng)
            t0 = _parse_ts_sec(prev.get("timestamp"))
            t1 = _parse_ts_sec(wp.get("timestamp"))
            if t0 is not None and t1 is not None and t1 > t0:
                implied_kmh = (d_m * 3.6) / (t1 - t0)
                if d_m > 300.0 and implied_kmh > 140.0:
                    outliers_removed += 1
                    continue

        cleaned.append(dict(wp))

    raw_dist_km = _total_path_km(cleaned)
    if len(cleaned) <= 2:
        return {
            "smoothed_waypoints": cleaned,
            "raw_count": raw_count,
            "smoothed_count": len(cleaned),
            "outliers_removed": outliers_removed,
            "compression_pct": 0.0,
            "raw_distance_km": raw_dist_km,
            "smoothed_distance_km": raw_dist_km,
        }

    # Stage 2: Thermal-preserving Douglas-Peucker
    n = len(cleaned)
    keep = [False] * n
    keep[0] = True
    keep[-1] = True

    last_pinned_temp: Optional[float] = None
    for i, wp in enumerate(cleaned):
        t_val = wp.get("cargo_temp_c")
        if t_val is not None:
            tf = float(t_val)
            if last_pinned_temp is None or abs(tf - last_pinned_temp) >= 0.5:
                keep[i] = True
                last_pinned_temp = tf

    # Run DP between pinned anchors
    anchors = [idx for idx, flag in enumerate(keep) if flag]
    for a_i in range(len(anchors) - 1):
        _douglas_peucker_indices(cleaned, anchors[a_i], anchors[a_i + 1], tolerance_m, keep)

    smoothed = [cleaned[i] for i in range(n) if keep[i]]
    road_snapped = False
    if snap_roads:
        snapped = snap_waypoints_to_roads(cleaned, cache_key=cache_key)
        if snapped:
            smoothed = snapped
            road_snapped = True

    smoothed_dist_km = _total_path_km(smoothed)
    compression_pct = round((1.0 - (len(smoothed) / max(1, raw_count))) * 100.0, 1)

    return {
        "smoothed_waypoints": smoothed,
        "raw_count": raw_count,
        "smoothed_count": len(smoothed),
        "outliers_removed": outliers_removed,
        "compression_pct": max(0.0, compression_pct),
        "raw_distance_km": raw_dist_km,
        "smoothed_distance_km": smoothed_dist_km,
        "road_snapped": road_snapped,
    }


def _route_distance_km(origin: Dict[str, Any], ordered_stops: List[Dict[str, Any]]) -> float:
    if not ordered_stops:
        return 0.0
    total_m = haversine_distance_m(
        float(origin["lat"]),
        float(origin["lng"]),
        float(ordered_stops[0]["lat"]),
        float(ordered_stops[0]["lng"]),
    )
    for i in range(1, len(ordered_stops)):
        total_m += haversine_distance_m(
            float(ordered_stops[i - 1]["lat"]),
            float(ordered_stops[i - 1]["lng"]),
            float(ordered_stops[i]["lat"]),
            float(ordered_stops[i]["lng"]),
        )
    return round(total_m / 1000.0, 2)


def _route_cost(
    origin: Dict[str, Any],
    ordered_stops: List[Dict[str, Any]],
    thermal_weight: float = 0.25,
) -> float:
    """Weighted objective: physical distance (km) + FEFO/thermal urgency penalty for late stops."""
    if not ordered_stops:
        return 0.0
    dist_km = _route_distance_km(origin, ordered_stops)
    urgency_penalty = 0.0
    for pos, st in enumerate(ordered_stops):
        urg = float(st.get("urgency_score", 0.0) or 0.0)
        urgency_penalty += pos * urg * thermal_weight
    return dist_km + urgency_penalty


def optimize_multi_stop_route(
    origin: Dict[str, Any],
    stops: List[Dict[str, Any]],
    avg_speed_kmh: float = 35.0,
    cooling_cost_per_hr_inr: float = 180.0,
) -> Dict[str, Any]:
    """
    Computes thermally-aware Nearest-Neighbor + 2-Opt delivery sequence.
    Returns baseline vs. optimized stops, km saved, minutes saved, and cooling/diesel ₹ saved.
    """
    valid_stops = [dict(s) for s in (stops or []) if s.get("lat") is not None and s.get("lng") is not None]
    if len(valid_stops) <= 1:
        base_km = _route_distance_km(origin, valid_stops)
        return {
            "origin": origin,
            "baseline_stops": valid_stops,
            "optimized_stops": valid_stops,
            "baseline_distance_km": base_km,
            "optimized_distance_km": base_km,
            "distance_saved_km": 0.0,
            "distance_saved_pct": 0.0,
            "time_saved_min": 0.0,
            "estimated_cost_saved_inr": 0.0,
        }

    baseline_km = _route_distance_km(origin, valid_stops)

    # Stage 1: Thermal-weighted Nearest-Neighbor seed
    remaining = list(valid_stops)
    ordered: List[Dict[str, Any]] = []
    cur_lat, cur_lng = float(origin["lat"]), float(origin["lng"])

    while remaining:
        best_idx = 0
        best_score = float("inf")
        for idx, cand in enumerate(remaining):
            d_km = haversine_distance_m(cur_lat, cur_lng, float(cand["lat"]), float(cand["lng"])) / 1000.0
            urg = float(cand.get("urgency_score", 0.0) or 0.0)
            score = d_km / (1.0 + 0.15 * max(0.0, urg))
            if score < best_score:
                best_score = score
                best_idx = idx
        chosen = remaining.pop(best_idx)
        ordered.append(chosen)
        cur_lat, cur_lng = float(chosen["lat"]), float(chosen["lng"])

    # Stage 2: 2-Opt local refinement
    improved = True
    best_cost = _route_cost(origin, ordered)
    n = len(ordered)
    while improved and n >= 3:
        improved = False
        for i in range(n - 1):
            for j in range(i + 1, n):
                candidate = ordered[:i] + list(reversed(ordered[i : j + 1])) + ordered[j + 1 :]
                cand_cost = _route_cost(origin, candidate)
                if cand_cost + 1e-6 < best_cost:
                    ordered = candidate
                    best_cost = cand_cost
                    improved = True

    opt_km = _route_distance_km(origin, ordered)
    # If 2-opt urgency weighting slightly increased raw km on tiny sets, keep whichever is <= baseline when urgencies are equal
    if opt_km > baseline_km and all(float(s.get("urgency_score", 0.0) or 0.0) == 0.0 for s in valid_stops):
        ordered = list(valid_stops)
        opt_km = baseline_km

    saved_km = round(max(0.0, baseline_km - opt_km), 2)
    saved_pct = round((saved_km / baseline_km) * 100.0, 1) if baseline_km > 0 else 0.0
    time_saved_min = round((saved_km / max(10.0, avg_speed_kmh)) * 60.0, 1)
    cost_saved_inr = round((time_saved_min / 60.0) * cooling_cost_per_hr_inr, 2)

    return {
        "origin": origin,
        "baseline_stops": valid_stops,
        "optimized_stops": ordered,
        "baseline_distance_km": baseline_km,
        "optimized_distance_km": opt_km,
        "distance_saved_km": saved_km,
        "distance_saved_pct": saved_pct,
        "time_saved_min": time_saved_min,
        "estimated_cost_saved_inr": cost_saved_inr,
    }
