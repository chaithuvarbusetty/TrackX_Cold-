"""Device registration and management repository mixin."""

import json
import os
import sqlite3
import time
import uuid
from typing import Any, Dict, List, Optional

from ..db_utils import FRONTEND_DB


REEFER_PRESETS: Dict[str, tuple[str, float, float]] = {
    "MINI_VAN": ("DIESEL_LPH", 1.0, 95.0),
    "MEDIUM_LCV": ("DIESEL_LPH", 1.8, 95.0),
    "HEAVY_TRAILER": ("DIESEL_LPH", 2.5, 95.0),
    "ELECTRIC_REEFER": ("ELECTRIC_KWH", 3.5, 9.5),
}


def _resolve_reefer_config(data: Dict[str, Any]) -> tuple[str, str, float, float]:
    r_class = str(data.get("reefer_class") or "HEAVY_TRAILER").strip().upper()
    if r_class not in REEFER_PRESETS:
        r_class = "HEAVY_TRAILER"
    def_mode, def_rate, def_tariff = REEFER_PRESETS[r_class]
    f_mode = str(data.get("fuel_mode") or def_mode).strip().upper()
    f_rate = float(data["fuel_rate"]) if data.get("fuel_rate") is not None else def_rate
    tariff = float(data["tariff_inr"]) if data.get("tariff_inr") is not None else def_tariff
    return r_class, f_mode, f_rate, tariff


class DevicesRepoMixin:
    def get_devices(self, owner_username: Optional[str] = None) -> List[Dict[str, Any]]:
        now = time.time()
        if self._devices_cache is None or (now - self._devices_cache_ts >= 60.0):
            with self.get_connection() as conn:
                cursor = conn.execute("""
                    SELECT device_id, node_id, imei, imsi, vehicle_name, cargo_type,
                           target_min_c, target_max_c, sampling_interval_sec, route_id,
                           owner_username
                    FROM devices ORDER BY device_id ASC
                """)
                devices = [dict(row) for row in cursor.fetchall()]

            self._devices_cache = devices
            self._devices_by_id_cache = {d["device_id"]: d for d in devices}
            self._devices_cache_ts = now

        if owner_username:
            return [d for d in self._devices_cache if d.get("owner_username") == owner_username]
        return self._devices_cache

    def get_device(self, device_id: str) -> Optional[Dict[str, Any]]:
        now = time.time()
        if self._devices_cache is not None and (now - self._devices_cache_ts < 60.0):
            if device_id in self._devices_by_id_cache:
                return self._devices_by_id_cache[device_id]

        with self.get_connection() as conn:
            cursor = conn.execute("SELECT * FROM devices WHERE device_id = ?", (device_id,))
            row = cursor.fetchone()
            dev = dict(row) if row else None
            if dev:
                self._devices_by_id_cache[device_id] = dev
            return dev

    def get_device_by_imei(self, imei: str) -> Optional[Dict[str, Any]]:
        clean_imei = str(imei).strip()
        if not clean_imei:
            return None
        devices = self.get_devices()
        for d in devices:
            if str(d.get("imei", "")).strip() == clean_imei:
                return d
        with self.get_connection() as conn:
            cursor = conn.execute("SELECT * FROM devices WHERE imei = ?", (clean_imei,))
            row = cursor.fetchone()
            return dict(row) if row else None

    def register_device(self, data: Dict[str, Any]) -> Dict[str, Any]:
        self.invalidate_devices_cache()
        dev_id = str(data["device_id"]).strip()
        vehicle_name = str(data["vehicle_name"]).strip()
        cargo_type = str(data["cargo_type"]).strip()
        target_min_c = float(data.get("target_min_c", 2.0))
        target_max_c = float(data.get("target_max_c", 8.0))
        sampling_interval_sec = int(data.get("sampling_interval_sec", 2))
        now_ms = int(time.time() * 1000)
        num = 100 + (hash(dev_id) % 899)
        node_id = f"NODE-{num}"
        imei = data.get("imei") or f"86073807047{num}1"
        imsi = f"404493400059{num}"
        route_id = 0
        owner_username = str(data.get("owner_username") or os.environ.get("ADMIN_USERNAME", "admin")).strip()
        r_class, f_mode, f_rate, tariff = _resolve_reefer_config(data)

        with self.get_connection() as conn:
            conn.execute("""
                INSERT INTO devices (
                    device_id, node_id, imei, imsi, vehicle_name, cargo_type,
                    target_min_c, target_max_c, sampling_interval_sec, route_id,
                    owner_username, reefer_class, fuel_mode, fuel_rate, tariff_inr, created_at_ms
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """, (dev_id, node_id, imei, imsi, vehicle_name, cargo_type, target_min_c, target_max_c, sampling_interval_sec, route_id, owner_username, r_class, f_mode, f_rate, tariff, now_ms))

            conn.execute("""
                INSERT INTO device_latest_state (
                    device_id, seq, recorded_at_ms, cargo_temp_c, ambient_temp_c, humidity_pct,
                    lat, lng, altitude_m, speed_kmh, heading_deg, satellites, location_accuracy_m,
                    network_rssi_dbm, lte_csq, node_rssi_dbm, node_connected, door_status, tamper,
                    battery_pct, compressor_active, distance_km, address, sub_area,
                    geofence_name, geofence_inside, predicted_temp_30m_c, excursion_risk_pct,
                    health_score, history_temps_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(device_id) DO UPDATE SET
                    seq = excluded.seq, recorded_at_ms = excluded.recorded_at_ms
            """, (
                dev_id, 0, 0, None, None, None, None, None, None, 0.0, 0, 0, None,
                -99, 0, None, 0, 'Standby', 0, None, 0, 0.0, 'Awaiting Telemetry / Registered', 'Standby',
                None, 0, None, 0.0, 100.0, json.dumps([])
            ))
            conn.commit()

        return {
            "device_id": dev_id,
            "node_id": node_id,
            "imei": imei,
            "imsi": imsi,
            "vehicle_name": vehicle_name,
            "cargo_type": cargo_type,
            "target_min_c": target_min_c,
            "target_max_c": target_max_c,
            "sampling_interval_sec": sampling_interval_sec,
            "route_id": route_id,
            "owner_username": owner_username,
            "reefer_class": r_class,
            "fuel_mode": f_mode,
            "fuel_rate": f_rate,
            "tariff_inr": tariff,
        }

    def delete_device(self, device_id: str) -> bool:
        self.invalidate_devices_cache()
        with self.get_connection() as conn:
            conn.execute("DELETE FROM trip_waypoints WHERE trip_id IN (SELECT trip_id FROM trips WHERE device_id = ?)", (device_id,))
            conn.execute("DELETE FROM trips WHERE device_id = ?", (device_id,))
            conn.execute("DELETE FROM telemetry_logs WHERE device_id = ?", (device_id,))
            conn.execute("DELETE FROM alerts WHERE device_id = ?", (device_id,))
            conn.execute("DELETE FROM device_latest_state WHERE device_id = ?", (device_id,))
            cur = conn.execute("DELETE FROM devices WHERE device_id = ?", (device_id,))
            conn.commit()
            return cur.rowcount > 0

    def update_device(self, device_id: str, data: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        self.invalidate_devices_cache()
        fields = []
        params = []

        if "vehicle_name" in data and str(data["vehicle_name"]).strip():
            fields.append("vehicle_name = ?")
            params.append(str(data["vehicle_name"]).strip())
        if "cargo_type" in data and str(data["cargo_type"]).strip():
            fields.append("cargo_type = ?")
            params.append(str(data["cargo_type"]).strip())
        if "target_min_c" in data and data["target_min_c"] is not None:
            fields.append("target_min_c = ?")
            params.append(float(data["target_min_c"]))
        if "target_max_c" in data and data["target_max_c"] is not None:
            fields.append("target_max_c = ?")
            params.append(float(data["target_max_c"]))
        if "sampling_interval_sec" in data and data["sampling_interval_sec"] is not None:
            fields.append("sampling_interval_sec = ?")
            params.append(int(data["sampling_interval_sec"]))
        if "imei" in data and str(data["imei"]).strip():
            fields.append("imei = ?")
            params.append(str(data["imei"]).strip())
        if "reefer_class" in data and data["reefer_class"]:
            r_class, f_mode, f_rate, tariff = _resolve_reefer_config(data)
            fields.extend(["reefer_class = ?", "fuel_mode = ?", "fuel_rate = ?", "tariff_inr = ?"])
            params.extend([r_class, f_mode, f_rate, tariff])
        else:
            if "fuel_mode" in data and data["fuel_mode"]:
                fields.append("fuel_mode = ?")
                params.append(str(data["fuel_mode"]).strip().upper())
            if "fuel_rate" in data and data["fuel_rate"] is not None:
                fields.append("fuel_rate = ?")
                params.append(float(data["fuel_rate"]))
            if "tariff_inr" in data and data["tariff_inr"] is not None:
                fields.append("tariff_inr = ?")
                params.append(float(data["tariff_inr"]))
        if "shelf_life_days" in data:
            val = data["shelf_life_days"]
            fields.append("shelf_life_days = ?")
            params.append(float(val) if val not in (None, "") else None)
        if "cargo_loaded_at_ms" in data:
            val = data["cargo_loaded_at_ms"]
            fields.append("cargo_loaded_at_ms = ?")
            params.append(int(val) if val not in (None, "") else None)

        if not fields:
            return self.get_device(device_id)

        params.append(device_id)
        sql = f"UPDATE devices SET {', '.join(fields)} WHERE device_id = ?"
        with self.get_connection() as conn:
            conn.execute(sql, tuple(params))
            conn.commit()

        if self.is_postgres and os.path.exists(FRONTEND_DB):
            try:
                with sqlite3.connect(FRONTEND_DB) as s_conn:
                    s_conn.execute(sql, tuple(params))
                    s_conn.commit()
            except Exception:
                pass

        self.invalidate_devices_cache()
        return self.get_device(device_id)

