"""Trip lifecycle, waypoint tracking, and halt detection repository mixin."""

import json
import time
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional

from ..db_utils import _haversine_meters, calculate_haynes_mkt_celsius


class TripsRepoMixin:
    def check_and_auto_close_inactive_trips(self, timeout_minutes: float = 30.0) -> int:
        """
        Automated 30-Minute Trip Inactivity & Stoppage Closure Rule:
        If a vehicle on an IN_PROGRESS trip:
        1. Has sent no telemetry payloads for >= 30 minutes, OR
        2. Has remained stopped (speed < 2.0 km/h) at the same location for >= 30 minutes,
        The active trip is immediately finalized, transitioned to COMPLETED, and the vehicle
        is updated to AT_STOP (speed 0.0 km/h).
        """
        now = time.time()
        closed_count = 0

        with self.get_connection() as conn:
            cur = conn.execute("SELECT * FROM trips WHERE status = 'IN_PROGRESS'")
            active_trips = [dict(r) for r in cur.fetchall()]

            for trip in active_trips:
                trip_id = trip["trip_id"]
                dev_id = trip["device_id"]

                # Get latest waypoint timestamp
                wp_cur = conn.execute(
                    "SELECT lat, lng, speed_kmh, cargo_temp_c, timestamp FROM trip_waypoints WHERE trip_id = ? ORDER BY seq DESC LIMIT 1",
                    (trip_id,)
                )
                last_wp = wp_cur.fetchone()

                # Get latest device state
                dev_cur = conn.execute(
                    "SELECT recorded_at_ms, speed_kmh, lat, lng, address FROM device_latest_state WHERE device_id = ?",
                    (dev_id,)
                )
                dev_state = dev_cur.fetchone()

                last_active_ts = None
                if last_wp and last_wp.get("timestamp"):
                    try:
                        wp_ts_str = str(last_wp["timestamp"]).replace("Z", "+00:00")
                        last_active_ts = datetime.fromisoformat(wp_ts_str).timestamp()
                    except Exception:
                        pass

                if last_active_ts is None and dev_state and dev_state.get("recorded_at_ms"):
                    last_active_ts = int(dev_state["recorded_at_ms"]) / 1000.0

                if last_active_ts is None:
                    try:
                        st_str = str(trip["start_time"]).replace("Z", "+00:00")
                        last_active_ts = datetime.fromisoformat(st_str).timestamp()
                    except Exception:
                        last_active_ts = now

                inactivity_sec = now - last_active_ts
                is_stationary = False
                if dev_state:
                    spd = float(dev_state.get("speed_kmh", 0.0) or 0.0)
                    is_stationary = spd < 2.0

                # 30-minute threshold for simulated units; 120-minute threshold for real GW-001 hardware
                effective_timeout_sec = 7200.0 if dev_id == "GW-001" else (timeout_minutes * 60.0)
                if inactivity_sec >= effective_timeout_sec or (dev_id != "GW-001" and is_stationary and inactivity_sec >= 1800.0):
                    try:
                        st_str = str(trip["start_time"]).replace("Z", "+00:00")
                        start_ts = datetime.fromisoformat(st_str).timestamp()
                    except Exception:
                        start_ts = last_active_ts - 1800.0

                    calc_duration = max(1.0, round((last_active_ts - start_ts) / 60.0, 1))
                    end_time_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(last_active_ts))

                    conn.execute("""
                        UPDATE trips
                        SET status = 'COMPLETED',
                            end_time = ?,
                            duration_minutes = ?
                        WHERE trip_id = ?
                    """, (end_time_iso, int(calc_duration), trip_id))

                    conn.execute("""
                        UPDATE device_latest_state
                        SET speed_kmh = 0.0
                        WHERE device_id = ?
                    """, (dev_id,))

                    self.invalidate_active_trips_cache(dev_id)
                    closed_count += 1

            if closed_count > 0:
                conn.commit()

        return closed_count

    def get_trips(
        self,
        device_id: Optional[str] = None,
        date_str: Optional[str] = None,
        days: Optional[int] = None,
    ) -> List[Dict[str, Any]]:
        self.check_and_auto_close_inactive_trips()
        with self.get_connection() as conn:
            clauses = []
            params: List[Any] = []
            if device_id and device_id != "ALL":
                clauses.append("device_id = ?")
                params.append(device_id)
            if isinstance(date_str, str) and date_str.strip():
                clauses.append("start_time LIKE ?")
                params.append(f"{date_str.strip()}%")
            elif isinstance(days, int) and days > 0:
                cutoff_iso = datetime.fromtimestamp(
                    time.time() - days * 86400, tz=timezone.utc
                ).strftime("%Y-%m-%dT%H:%M:%SZ")
                clauses.append("start_time >= ?")
                params.append(cutoff_iso)

            where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
            cursor = conn.execute(
                f"SELECT * FROM trips {where_sql} ORDER BY start_time DESC",
                tuple(params),
            )
            trips = [dict(r) for r in cursor.fetchall()]
            if not trips:
                return trips

            # Bulk fetch waypoints for all returned trips in 1 query (eliminates N+1)
            trip_ids = [t["trip_id"] for t in trips]
            placeholders = ",".join("?" for _ in trip_ids)
            cur_all_wps = conn.execute(
                f"SELECT trip_id, lat, lng, cargo_temp_c, timestamp FROM trip_waypoints WHERE trip_id IN ({placeholders}) ORDER BY trip_id, seq ASC",
                tuple(trip_ids),
            )
            wps_by_trip: Dict[str, List[Dict[str, Any]]] = {}
            for w in cur_all_wps.fetchall():
                wps_by_trip.setdefault(w["trip_id"], []).append(dict(w))

            for t in trips:
                wps = wps_by_trip.get(t["trip_id"], [])
                w_temps = [float(w["cargo_temp_c"]) for w in wps if w.get("cargo_temp_c") is not None]
                if w_temps:
                    t["min_temp_c"] = round(min(w_temps), 1)
                    t["max_temp_c"] = round(max(w_temps), 1)
                    t["mkt_temp_c"] = calculate_haynes_mkt_celsius(w_temps)
                else:
                    t["min_temp_c"] = None
                    t["max_temp_c"] = None
                    t["mkt_temp_c"] = None

                if len(wps) > 1:
                    try:
                        sum_m = sum(_haversine_meters(float(wps[k-1]["lat"]), float(wps[k-1]["lng"]), float(wps[k]["lat"]), float(wps[k]["lng"])) for k in range(1, len(wps)))
                        t["total_distance_km"] = round(sum_m / 1000.0, 1)
                        t0 = datetime.fromisoformat(str(wps[0]["timestamp"]).replace("Z", "+00:00")).timestamp()
                        t1 = datetime.fromisoformat(str(wps[-1]["timestamp"]).replace("Z", "+00:00")).timestamp()
                        t["duration_minutes"] = max(1, round((t1 - t0) / 60.0))
                    except Exception:
                        pass

            return trips

    def get_trip_details(self, trip_id: str) -> Optional[Dict[str, Any]]:
        self.check_and_auto_close_inactive_trips()
        with self.get_connection() as conn:
            cur_trip = conn.execute("SELECT * FROM trips WHERE trip_id = ?", (trip_id,))
            trip_row = cur_trip.fetchone()
            if not trip_row:
                return None
            trip = dict(trip_row)

            cur_wp = conn.execute("""
                SELECT lat, lng, speed_kmh, heading_deg, cargo_temp_c, timestamp
                FROM trip_waypoints WHERE trip_id = ? ORDER BY seq ASC
            """, (trip_id,))
            waypoints = [dict(w) for w in cur_wp.fetchall()]

            cur_halts = conn.execute("""
                SELECT lat, lng, duration_minutes, start_time, end_time, start_temp_c, end_temp_c, location_name
                FROM trip_halts WHERE trip_id = ?
            """, (trip_id,))
            halts = [dict(h) for h in cur_halts.fetchall()]

        # 1. GPS kinematic speed calculation for waypoints & outlier guard
        for i in range(len(waypoints)):
            wp = waypoints[i]
            if i > 0:
                prev = waypoints[i - 1]
                try:
                    d_m = _haversine_meters(float(prev["lat"]), float(prev["lng"]), float(wp["lat"]), float(wp["lng"]))
                    t_curr = datetime.fromisoformat(str(wp["timestamp"]).replace("Z", "+00:00")).timestamp()
                    t_prev = datetime.fromisoformat(str(prev["timestamp"]).replace("Z", "+00:00")).timestamp()
                    dt = max(1.0, t_curr - t_prev)
                    implied_spd = (d_m * 3.6) / dt
                    if d_m > 300.0 and implied_spd > 140.0:
                        wp["speed_kmh"] = 0.0
                    elif wp.get("speed_kmh") is None or float(wp.get("speed_kmh", 0.0)) <= 0.5:
                        if d_m >= 3.0 and dt < 3600.0:
                            wp["speed_kmh"] = round(min(130.0, implied_spd), 1)
                except Exception:
                    pass

        # 2. Temperature compliance and metrics calculation
        valid_temps = [float(w["cargo_temp_c"]) for w in waypoints if w.get("cargo_temp_c") is not None]
        if valid_temps:
            trip["min_temp_c"] = round(min(valid_temps), 1)
            trip["max_temp_c"] = round(max(valid_temps), 1)
            trip["mkt_temp_c"] = calculate_haynes_mkt_celsius(valid_temps)
        else:
            trip["min_temp_c"] = None
            trip["max_temp_c"] = None
            trip["mkt_temp_c"] = None
            for h in halts:
                h["start_temp_c"] = None
                h["end_temp_c"] = None

        # 3. Trip average and max speed, exact haversine distance, and duration
        calc_speeds = [float(w["speed_kmh"]) for w in waypoints if w.get("speed_kmh") is not None and float(w["speed_kmh"]) > 0]
        if calc_speeds:
            trip["max_speed_kmh"] = round(max(calc_speeds), 1)
            trip["avg_speed_kmh"] = round(sum(calc_speeds) / len(calc_speeds), 1)

        if len(waypoints) > 1:
            try:
                sum_m = 0.0
                for k in range(1, len(waypoints)):
                    seg_m = _haversine_meters(float(waypoints[k-1]["lat"]), float(waypoints[k-1]["lng"]), float(waypoints[k]["lat"]), float(waypoints[k]["lng"]))
                    try:
                        tk0 = datetime.fromisoformat(str(waypoints[k-1]["timestamp"]).replace("Z", "+00:00")).timestamp()
                        tk1 = datetime.fromisoformat(str(waypoints[k]["timestamp"]).replace("Z", "+00:00")).timestamp()
                        seg_spd = (seg_m * 3.6) / max(1.0, tk1 - tk0)
                    except Exception:
                        seg_spd = 0.0
                    if not (seg_m > 300.0 and seg_spd > 140.0):
                        sum_m += seg_m
                trip["total_distance_km"] = round(sum_m / 1000.0, 1)

                t0 = datetime.fromisoformat(str(waypoints[0]["timestamp"]).replace("Z", "+00:00")).timestamp()
                t1 = datetime.fromisoformat(str(waypoints[-1]["timestamp"]).replace("Z", "+00:00")).timestamp()
                diff_mins = max(1, round((t1 - t0) / 60.0))
                trip["duration_minutes"] = diff_mins
                trip["start_time"] = waypoints[0]["timestamp"]
                if trip.get("status") == "COMPLETED":
                    trip["end_time"] = waypoints[-1]["timestamp"]
            except Exception:
                pass

        # Auto-detect halts from waypoints if trip_halts table has no entries
        if not halts and len(waypoints) >= 2:
            try:
                anchor_idx = 0
                for idx in range(1, len(waypoints)):
                    a_wp = waypoints[anchor_idx]
                    c_wp = waypoints[idx]
                    d_halt = _haversine_meters(float(a_wp["lat"]), float(a_wp["lng"]), float(c_wp["lat"]), float(c_wp["lng"]))
                    spd_val = float(c_wp.get("speed_kmh") or 0.0)
                    is_still_halted = (d_halt <= 50.0 or spd_val < 2.0) and idx < len(waypoints) - 1
                    if not is_still_halted:
                        end_wp = waypoints[idx - 1] if (d_halt > 50.0 and idx - 1 > anchor_idx) else c_wp
                        t_start = datetime.fromisoformat(str(a_wp["timestamp"]).replace("Z", "+00:00")).timestamp()
                        t_end = datetime.fromisoformat(str(end_wp["timestamp"]).replace("Z", "+00:00")).timestamp()
                        dur_min = round((t_end - t_start) / 60.0)
                        if dur_min >= 2:
                            halts.append({
                                "lat": float(a_wp["lat"]),
                                "lng": float(a_wp["lng"]),
                                "duration_minutes": dur_min,
                                "start_time": a_wp["timestamp"],
                                "end_time": end_wp["timestamp"],
                                "start_temp_c": float(a_wp["cargo_temp_c"]) if a_wp.get("cargo_temp_c") is not None else None,
                                "end_temp_c": float(end_wp["cargo_temp_c"]) if end_wp.get("cargo_temp_c") is not None else None,
                                "location_name": f"Stop ({float(a_wp['lat']):.4f}, {float(a_wp['lng']):.4f})",
                            })
                        anchor_idx = idx
            except Exception:
                pass
        trip["halt_count"] = len(halts)

        trip["waypoints"] = waypoints
        trip["halts"] = halts
        return trip

    def get_daily_trips_for_device(self, device_id: str, date_str: Optional[str] = None) -> List[Dict[str, Any]]:
        """Retrieves all trip routes and breadcrumbs for a vehicle on a specific day for cumulative daily map display."""
        if not isinstance(date_str, str) or not date_str.strip():
            date_str = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        today_start_iso = f"{date_str}T00:00:00"
        today_like = f"{date_str}%"

        with self.get_connection() as conn:
            cur = conn.execute(
                "SELECT * FROM trips WHERE device_id = ? AND (start_time >= ? OR start_time LIKE ?) ORDER BY start_time ASC",
                (device_id, today_start_iso, today_like)
            )
            trips = [dict(r) for r in cur.fetchall()]

        out = []
        for t in trips:
            td = self.get_trip_details(t["trip_id"])
            if td and td.get("waypoints"):
                out.append({
                    "trip_id": td["trip_id"],
                    "origin": td["origin"],
                    "destination": td["destination"],
                    "status": td["status"],
                    "start_time": td.get("start_time"),
                    "end_time": td.get("end_time"),
                    "duration_minutes": td.get("duration_minutes"),
                    "total_distance_km": td.get("total_distance_km"),
                    "waypoints": td["waypoints"],
                    "halts": td.get("halts", [])
                })
        return out

    def get_active_trip_for_device(self, device_id: str) -> Optional[Dict[str, Any]]:
        self.check_and_auto_close_inactive_trips()
        now = time.time()
        cached = self._active_trip_cache.get(device_id)
        if cached and (now - cached[0] < 15.0):
            return cached[1]

        with self.get_connection() as conn:
            cur = conn.execute(
                "SELECT * FROM trips WHERE device_id = ? AND status = 'IN_PROGRESS' ORDER BY start_time DESC LIMIT 1",
                (device_id,)
            )
            row = cur.fetchone()
            trip = dict(row) if row else None

        self._active_trip_cache[device_id] = (now, trip)
        return trip

    def append_trip_waypoint(
        self, trip_id: str, lat: float, lng: float, speed_kmh: float, heading_deg: int, cargo_temp_c: Optional[float], timestamp: str
    ):
        with self.get_connection() as conn:
            cur_last = conn.execute("SELECT lat, lng, timestamp, seq FROM trip_waypoints WHERE trip_id = ? ORDER BY seq DESC LIMIT 1", (trip_id,))
            last_wp = cur_last.fetchone()
            
            calc_spd = speed_kmh
            if last_wp and last_wp.get("lat") is not None and last_wp.get("lng") is not None:
                try:
                    d_m = _haversine_meters(float(last_wp["lat"]), float(last_wp["lng"]), lat, lng)
                    t1 = datetime.fromisoformat(str(last_wp["timestamp"]).replace("Z", "+00:00")).timestamp()
                    t2 = datetime.fromisoformat(str(timestamp).replace("Z", "+00:00")).timestamp()
                    dt = max(1.0, t2 - t1)
                    implied_spd = (d_m * 3.6) / dt
                    # Reject teleport / cell-tower fallback spikes
                    if d_m > 300.0 and implied_spd > 140.0:
                        return
                    # Skip duplicate stationary points (< 3m movement and < 2 km/h)
                    if d_m < 3.0 and (calc_spd is None or calc_spd < 2.0):
                        return
                    if (calc_spd is None or calc_spd <= 0.5) and d_m >= 3.0 and dt < 3600.0:
                        calc_spd = round(min(130.0, implied_spd), 1)
                except Exception:
                    pass

            seq = (int(last_wp["seq"]) + 1) if last_wp else 1
            temp_val = float(cargo_temp_c) if (cargo_temp_c is not None and str(cargo_temp_c).strip() not in ["", "None", "null", "NONE", "NULL"]) else None
            conn.execute("""
                INSERT INTO trip_waypoints (trip_id, seq, lat, lng, speed_kmh, heading_deg, cargo_temp_c, timestamp)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """, (trip_id, seq, lat, lng, calc_spd or 0.0, heading_deg, temp_val, timestamp))
            conn.commit()

    def create_trip(self, data: Dict[str, Any]) -> Dict[str, Any]:
        """Creates and dispatches a new active journey manifest for any fleet or IoT hardware device."""
        dev_id = str(data["device_id"]).strip()
        trip_id = data.get("trip_id")
        if not trip_id:
            year = datetime.now(timezone.utc).year
            ms_suffix = int(time.time() * 1000) % 100000
            trip_id = f"TRP-{year}-{ms_suffix:05d}"

        origin = str(data.get("origin") or "Hyderabad Central Dispatch").strip()
        destination = str(data.get("destination") or "Regional Cold Storage").strip()
        now_iso = data.get("start_time") or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

        with self.get_connection() as conn:
            conn.execute("""
                UPDATE trips SET status = 'COMPLETED', end_time = ?
                WHERE device_id = ? AND status = 'IN_PROGRESS'
            """, (now_iso, dev_id))

            conn.execute("""
                INSERT INTO trips (
                    trip_id, device_id, origin, destination, start_time, end_time,
                    duration_minutes, total_distance_km, avg_speed_kmh, max_speed_kmh,
                    min_temp_c, max_temp_c, mkt_temp_c, halt_count, excursion_flag, status
                ) VALUES (?, ?, ?, ?, ?, NULL, 0, 0.0, 0.0, 0.0, NULL, NULL, NULL, 0, 0, 'IN_PROGRESS')
                ON CONFLICT (trip_id) DO UPDATE SET
                    status = 'IN_PROGRESS',
                    origin = EXCLUDED.origin,
                    destination = EXCLUDED.destination,
                    start_time = EXCLUDED.start_time
            """, (trip_id, dev_id, origin, destination, now_iso))

            cur_s = conn.execute("SELECT lat, lng, speed_kmh, heading_deg, cargo_temp_c FROM device_latest_state WHERE device_id = ?", (dev_id,))
            s_row = cur_s.fetchone()
            if s_row and s_row.get("lat") is not None and s_row.get("lng") is not None:
                conn.execute("""
                    INSERT INTO trip_waypoints (trip_id, seq, lat, lng, speed_kmh, heading_deg, cargo_temp_c, timestamp)
                    VALUES (?, 1, ?, ?, ?, ?, ?, ?)
                """, (
                    trip_id, float(s_row["lat"]), float(s_row["lng"]),
                    float(s_row.get("speed_kmh") or 0.0), int(s_row.get("heading_deg") or 0),
                    s_row.get("cargo_temp_c"), now_iso
                ))
            conn.commit()

        self.invalidate_active_trips_cache(dev_id)
        return self.get_trip_details(trip_id) or {
            "trip_id": trip_id, "device_id": dev_id, "origin": origin,
            "destination": destination, "status": "IN_PROGRESS", "start_time": now_iso
        }

    def complete_trip(self, trip_id: str) -> Optional[Dict[str, Any]]:
        """Finalizes an active journey manifest, calculating total distance, duration, and MKT compliance."""
        details = self.get_trip_details(trip_id)
        if not details:
            return None

        now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        with self.get_connection() as conn:
            conn.execute("""
                UPDATE trips
                SET status = 'COMPLETED',
                    end_time = COALESCE(end_time, ?)
                WHERE trip_id = ?
            """, (now_iso, trip_id))
            conn.commit()

        self.invalidate_active_trips_cache(details.get("device_id"))
        return self.get_trip_details(trip_id)

