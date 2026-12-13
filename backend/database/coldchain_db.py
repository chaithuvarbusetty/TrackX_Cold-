"""
==============================================================================
FILE: coldchain_db.py
PURPOSE:
High-Performance PostgreSQL Data Access Layer for ColdChain Telemetry CMS.
Handles connection pooling, indexed covering queries, pre-aggregated
24h temperature rollups, and materialized device_latest_state synchronization.
==============================================================================
"""

import os
import re
import math
import sqlite3
import json
import time
from datetime import datetime, timezone
from typing import List, Dict, Any, Optional

from .db_utils import (
    BASE_DIR,
    FRONTEND_DB,
    BACKEND_DB,
    FALLBACK_DB,
    SCHEMA_POSTGRES_PATH,
    DEFAULT_DB_PATH,
    psycopg2,
    RealDictCursor,
    Json,
    SimpleConnectionPool,
    _haversine_meters,
    calculate_haynes_mkt_celsius,
    PostgresCursorWrapper,
    PostgresConnectionWrapper,
    sqlite_row_factory,
)
from .repos import DevicesRepoMixin, TripsRepoMixin, AlertsRepoMixin


class ColdChainDatabase(DevicesRepoMixin, TripsRepoMixin, AlertsRepoMixin):
    def __init__(self, db_path: Optional[str] = None):
        self.database_url = os.environ.get("DATABASE_URL", "").strip()
        self.is_postgres = bool(
            self.database_url and (
                self.database_url.startswith("postgres://") or
                self.database_url.startswith("postgresql://")
            )
        )
        self.db_path = db_path or os.environ.get("COLDCHAIN_DB_PATH", DEFAULT_DB_PATH)
        self.pg_pool = None

        if self.is_postgres:
            if psycopg2 is None:
                raise RuntimeError("psycopg2 is required for PostgreSQL. Run: pip install psycopg2-binary")
            try:
                self.pg_pool = SimpleConnectionPool(1, 20, self.database_url, connect_timeout=3)
                from urllib.parse import urlparse
                parsed_pg = urlparse(self.database_url)
                pg_host = f"{parsed_pg.hostname or 'localhost'}:{parsed_pg.port or 5432}{parsed_pg.path or ''}"
                print(f"[*] ColdChain Database Engine: PostgreSQL ({pg_host})", flush=True)
            except Exception as pg_err:
                print(f"[!] PostgreSQL connection unavailable ({pg_err}). Falling back automatically to high-performance SQLite WAL.", flush=True)
                self.is_postgres = False
                self.pg_pool = None
                os.makedirs(os.path.dirname(os.path.abspath(self.db_path)), exist_ok=True)
                print(f"[*] ColdChain Database Engine: SQLite WAL ({self.db_path})", flush=True)
        else:
            os.makedirs(os.path.dirname(os.path.abspath(self.db_path)), exist_ok=True)
            print(f"[*] ColdChain Database Engine: SQLite WAL ({self.db_path})", flush=True)

        self.recent_latencies: List[float] = []
        self.last_benchmarks: List[Dict[str, Any]] = []
        self.last_benchmarked_at: str = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())

        # High-Performance In-Memory Cache Layer (O(1) lookups for rarely changing metadata)
        self._devices_cache: Optional[List[Dict[str, Any]]] = None
        self._devices_by_id_cache: Dict[str, Dict[str, Any]] = {}
        self._devices_cache_ts: float = 0.0

        self._geofences_cache: Optional[List[Dict[str, Any]]] = None
        self._geofences_cache_ts: float = 0.0

        self._active_trip_cache: Dict[str, Any] = {}
        self._trip_next_seq: Dict[str, int] = {}

        self._total_db_rows_cache: int = 0
        self._total_db_rows_cache_ts: float = 0.0

        self.init_schema()

    def get_connection(self):
        if self.is_postgres:
            raw_conn = self.pg_pool.getconn()
            return PostgresConnectionWrapper(raw_conn, pool=self.pg_pool)

        conn = sqlite3.connect(self.db_path, timeout=30.0, check_same_thread=False)
        conn.row_factory = sqlite_row_factory
        try:
            conn.execute("PRAGMA journal_mode = WAL;")
            conn.execute("PRAGMA synchronous = NORMAL;")
            conn.execute("PRAGMA cache_size = -64000;")
            conn.execute("PRAGMA temp_store = MEMORY;")
            conn.execute("PRAGMA busy_timeout = 30000;")
        except Exception:
            pass
        return conn

    def init_schema(self):
        admin_owner = os.environ.get("ADMIN_USERNAME", "admin").strip()
        if self.is_postgres:
            if os.path.exists(SCHEMA_POSTGRES_PATH):
                with open(SCHEMA_POSTGRES_PATH, "r", encoding="utf-8") as f:
                    schema_sql = f.read()
                with self.get_connection() as conn:
                    conn.executescript(schema_sql)
                    conn.execute("ALTER TABLE devices ADD COLUMN IF NOT EXISTS owner_username VARCHAR(64);")
                    conn.execute(
                        "UPDATE devices SET owner_username = ? WHERE owner_username IS NULL OR owner_username = ''",
                        (admin_owner,),
                    )
                    conn.execute("""
                        CREATE TABLE IF NOT EXISTS users (
                            username VARCHAR(64) PRIMARY KEY,
                            email VARCHAR(160),
                            password_hash TEXT NOT NULL,
                            role VARCHAR(32) NOT NULL DEFAULT 'operator',
                            created_at_ms BIGINT NOT NULL
                        );
                    """)
                    conn.execute("ALTER TABLE users ADD COLUMN IF NOT EXISTS email VARCHAR(160);")
                    conn.execute("ALTER TABLE telemetry_logs ADD COLUMN IF NOT EXISTS co2_ppm DOUBLE PRECISION;")
                    conn.execute("ALTER TABLE telemetry_logs ADD COLUMN IF NOT EXISTS voc_alcohol DOUBLE PRECISION;")
                    conn.execute("ALTER TABLE device_latest_state ADD COLUMN IF NOT EXISTS co2_ppm DOUBLE PRECISION;")
                    conn.execute("ALTER TABLE device_latest_state ADD COLUMN IF NOT EXISTS voc_alcohol DOUBLE PRECISION;")
                    conn.execute("ALTER TABLE devices ADD COLUMN IF NOT EXISTS reefer_class VARCHAR(32) NOT NULL DEFAULT 'HEAVY_TRAILER';")
                    conn.execute("ALTER TABLE devices ADD COLUMN IF NOT EXISTS fuel_mode VARCHAR(16) NOT NULL DEFAULT 'DIESEL_LPH';")
                    conn.execute("ALTER TABLE devices ADD COLUMN IF NOT EXISTS fuel_rate DOUBLE PRECISION NOT NULL DEFAULT 2.5;")
                    conn.execute("ALTER TABLE devices ADD COLUMN IF NOT EXISTS tariff_inr DOUBLE PRECISION NOT NULL DEFAULT 95.0;")
                    conn.execute("ALTER TABLE devices ADD COLUMN IF NOT EXISTS shelf_life_days DOUBLE PRECISION;")
                    conn.execute("ALTER TABLE devices ADD COLUMN IF NOT EXISTS cargo_loaded_at_ms BIGINT;")
                    conn.commit()
            return

        with self.get_connection() as conn:
            conn.executescript("""
            CREATE TABLE IF NOT EXISTS devices (
                device_id TEXT PRIMARY KEY,
                node_id TEXT NOT NULL,
                imei TEXT NOT NULL,
                imsi TEXT NOT NULL,
                vehicle_name TEXT NOT NULL,
                cargo_type TEXT NOT NULL,
                target_min_c REAL NOT NULL DEFAULT 2.0,
                target_max_c REAL NOT NULL DEFAULT 8.0,
                sampling_interval_sec INTEGER NOT NULL DEFAULT 2,
                route_id INTEGER NOT NULL DEFAULT 0,
                created_at_ms INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS telemetry_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                seq INTEGER NOT NULL,
                device_id TEXT NOT NULL,
                node_id TEXT NOT NULL,
                recorded_at_ms INTEGER NOT NULL,
                cargo_temp_c REAL,
                ambient_temp_c REAL,
                humidity_pct REAL,
                co2_ppm REAL,
                voc_alcohol REAL,
                lat REAL,
                lng REAL,
                altitude_m REAL,
                speed_kmh REAL NOT NULL,
                heading_deg INTEGER NOT NULL,
                satellites INTEGER NOT NULL,
                location_accuracy_m REAL,
                network_rssi_dbm INTEGER NOT NULL,
                lte_csq INTEGER NOT NULL,
                node_rssi_dbm INTEGER DEFAULT -65,
                node_connected INTEGER NOT NULL,
                door_status TEXT NOT NULL,
                tamper INTEGER NOT NULL,
                battery_pct REAL,
                compressor_active INTEGER NOT NULL,
                distance_km REAL NOT NULL,
                address TEXT NOT NULL,
                sub_area TEXT NOT NULL,
                geofence_name TEXT,
                geofence_inside INTEGER NOT NULL DEFAULT 0
            );

            CREATE INDEX IF NOT EXISTS idx_telem_dev_ts_cov
                ON telemetry_logs (device_id, recorded_at_ms DESC, cargo_temp_c, speed_kmh, lat, lng);

            CREATE INDEX IF NOT EXISTS idx_telem_dev_ts
                ON telemetry_logs (device_id, recorded_at_ms DESC);

            CREATE INDEX IF NOT EXISTS idx_telem_dev_seq
                ON telemetry_logs (device_id, seq DESC);

            CREATE INDEX IF NOT EXISTS idx_telem_ts
                ON telemetry_logs (recorded_at_ms DESC);

            CREATE TABLE IF NOT EXISTS device_latest_state (
                device_id TEXT PRIMARY KEY,
                seq INTEGER NOT NULL,
                recorded_at_ms INTEGER NOT NULL,
                cargo_temp_c REAL,
                ambient_temp_c REAL,
                humidity_pct REAL,
                co2_ppm REAL,
                voc_alcohol REAL,
                lat REAL,
                lng REAL,
                altitude_m REAL,
                speed_kmh REAL NOT NULL,
                heading_deg INTEGER NOT NULL,
                satellites INTEGER NOT NULL,
                location_accuracy_m REAL,
                network_rssi_dbm INTEGER NOT NULL,
                lte_csq INTEGER NOT NULL,
                node_rssi_dbm INTEGER DEFAULT -65,
                node_connected INTEGER NOT NULL,
                door_status TEXT NOT NULL,
                tamper INTEGER NOT NULL,
                battery_pct REAL,
                compressor_active INTEGER NOT NULL,
                distance_km REAL NOT NULL,
                address TEXT NOT NULL,
                sub_area TEXT NOT NULL,
                geofence_name TEXT,
                geofence_inside INTEGER NOT NULL DEFAULT 0,
                predicted_temp_30m_c REAL,
                excursion_risk_pct REAL NOT NULL DEFAULT 0,
                health_score REAL NOT NULL DEFAULT 96,
                history_temps_json TEXT NOT NULL DEFAULT '[]'
            );

            CREATE TABLE IF NOT EXISTS temp_rollups_hourly (
                bucket_epoch_hr INTEGER PRIMARY KEY,
                label TEXT NOT NULL,
                sum_temp REAL NOT NULL,
                min_temp REAL NOT NULL,
                max_temp REAL NOT NULL,
                readings_count INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS trips (
                trip_id TEXT PRIMARY KEY,
                device_id TEXT NOT NULL,
                origin TEXT NOT NULL,
                destination TEXT NOT NULL,
                start_time TEXT NOT NULL,
                end_time TEXT,
                duration_minutes INTEGER NOT NULL,
                total_distance_km REAL NOT NULL,
                avg_speed_kmh REAL NOT NULL,
                max_speed_kmh REAL NOT NULL,
                min_temp_c REAL NOT NULL,
                max_temp_c REAL NOT NULL,
                mkt_temp_c REAL NOT NULL,
                halt_count INTEGER NOT NULL,
                excursion_flag INTEGER NOT NULL DEFAULT 0,
                status TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_trips_device_start
                ON trips (device_id, start_time DESC);

            CREATE INDEX IF NOT EXISTS idx_trips_dev_status_start
                ON trips (device_id, status, start_time DESC);

            CREATE INDEX IF NOT EXISTS idx_trips_status
                ON trips (status);

            CREATE TABLE IF NOT EXISTS trip_waypoints (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                trip_id TEXT NOT NULL,
                seq INTEGER NOT NULL,
                lat REAL NOT NULL,
                lng REAL NOT NULL,
                speed_kmh REAL NOT NULL,
                heading_deg INTEGER NOT NULL,
                cargo_temp_c REAL,
                timestamp TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_trip_wp_trip_seq
                ON trip_waypoints (trip_id, seq ASC);

            CREATE INDEX IF NOT EXISTS idx_trip_wp_trip_seq_desc
                ON trip_waypoints (trip_id, seq DESC);

            CREATE TABLE IF NOT EXISTS trip_halts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                trip_id TEXT NOT NULL,
                lat REAL NOT NULL,
                lng REAL NOT NULL,
                duration_minutes INTEGER NOT NULL,
                start_time TEXT NOT NULL,
                end_time TEXT NOT NULL,
                start_temp_c REAL NOT NULL,
                end_temp_c REAL NOT NULL,
                location_name TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_trip_halts_trip
                ON trip_halts (trip_id);

            CREATE TABLE IF NOT EXISTS geofences (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                device_id TEXT NOT NULL,
                geometry_json TEXT NOT NULL,
                rules_json TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1,
                created_at_ms INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_geofences_enabled_dev
                ON geofences (enabled, device_id);

            CREATE TABLE IF NOT EXISTS alerts (
                alert_id TEXT PRIMARY KEY,
                device_id TEXT NOT NULL,
                alert_type TEXT NOT NULL,
                message TEXT NOT NULL,
                severity TEXT NOT NULL,
                ai_analysis TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'Active',
                created_at_ms INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_alerts_status_ts
                ON alerts (status, created_at_ms DESC);

            CREATE INDEX IF NOT EXISTS idx_alerts_status_sev
                ON alerts (status, severity);

            CREATE INDEX IF NOT EXISTS idx_alerts_dev_status_ts
                ON alerts (device_id, status, created_at_ms DESC);

            CREATE TABLE IF NOT EXISTS users (
                username TEXT PRIMARY KEY,
                email TEXT,
                password_hash TEXT NOT NULL,
                role TEXT NOT NULL DEFAULT 'operator',
                created_at_ms INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_alerts_device_ts
                ON alerts (device_id, created_at_ms DESC);

            CREATE TABLE IF NOT EXISTS registered_mobile_devices (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                phone_number TEXT NOT NULL UNIQUE,
                recipient_name TEXT NOT NULL,
                device_name TEXT NOT NULL,
                channel TEXT NOT NULL,
                push_subscription_json TEXT,
                notify_temperature INTEGER NOT NULL DEFAULT 1,
                notify_door INTEGER NOT NULL DEFAULT 1,
                notify_tamper INTEGER NOT NULL DEFAULT 1,
                notify_offline INTEGER NOT NULL DEFAULT 1,
                is_active INTEGER NOT NULL DEFAULT 1,
                created_at_ms INTEGER NOT NULL,
                last_notified_at_ms INTEGER
            );
            """)
            if self.is_postgres:
                conn.execute("ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT;")
                conn.execute("ALTER TABLE devices ADD COLUMN IF NOT EXISTS owner_username TEXT;")
            else:
                cols = [r["name"] for r in conn.execute("PRAGMA table_info(users)").fetchall()]
                if "email" not in cols:
                    conn.execute("ALTER TABLE users ADD COLUMN email TEXT;")
                d_cols = [r["name"] for r in conn.execute("PRAGMA table_info(devices)").fetchall()]
                if "owner_username" not in d_cols:
                    conn.execute("ALTER TABLE devices ADD COLUMN owner_username TEXT;")
                if "reefer_class" not in d_cols:
                    conn.execute("ALTER TABLE devices ADD COLUMN reefer_class TEXT DEFAULT 'HEAVY_TRAILER';")
                if "fuel_mode" not in d_cols:
                    conn.execute("ALTER TABLE devices ADD COLUMN fuel_mode TEXT DEFAULT 'DIESEL_LPH';")
                if "fuel_rate" not in d_cols:
                    conn.execute("ALTER TABLE devices ADD COLUMN fuel_rate REAL DEFAULT 2.5;")
                if "tariff_inr" not in d_cols:
                    conn.execute("ALTER TABLE devices ADD COLUMN tariff_inr REAL DEFAULT 95.0;")
                if "shelf_life_days" not in d_cols:
                    conn.execute("ALTER TABLE devices ADD COLUMN shelf_life_days REAL;")
                if "cargo_loaded_at_ms" not in d_cols:
                    conn.execute("ALTER TABLE devices ADD COLUMN cargo_loaded_at_ms INTEGER;")
                for tbl in ("telemetry_logs", "device_latest_state"):
                    t_cols = [r["name"] for r in conn.execute(f"PRAGMA table_info({tbl})").fetchall()]
                    if "co2_ppm" not in t_cols:
                        conn.execute(f"ALTER TABLE {tbl} ADD COLUMN co2_ppm REAL;")
                    if "voc_alcohol" not in t_cols:
                        conn.execute(f"ALTER TABLE {tbl} ADD COLUMN voc_alcohol REAL;")
            conn.execute(
                "UPDATE devices SET owner_username = ? WHERE owner_username IS NULL OR owner_username = ''",
                (admin_owner,),
            )
            conn.commit()

    def track_latency(self, latency_ms: float):
        self.recent_latencies.append(latency_ms)
        if len(self.recent_latencies) > 40:
            self.recent_latencies.pop(0)

    # --- CACHE MANAGEMENT ---
    def invalidate_devices_cache(self):
        self._devices_cache = None
        self._devices_by_id_cache.clear()
        self._devices_cache_ts = 0.0

    def invalidate_geofences_cache(self):
        self._geofences_cache = None
        self._geofences_cache_ts = 0.0

    def invalidate_active_trips_cache(self, device_id: Optional[str] = None):
        if device_id:
            self._active_trip_cache.pop(device_id, None)
        else:
            self._active_trip_cache.clear()

    # --- DEVICES ---
    def get_user(self, identifier: str) -> Optional[Dict[str, Any]]:
        ident = identifier.strip()
        with self.get_connection() as conn:
            cur = conn.execute(
                "SELECT username, email, password_hash, role, created_at_ms FROM users WHERE username = ? OR LOWER(email) = LOWER(?)",
                (ident, ident),
            )
            row = cur.fetchone()
            return dict(row) if row else None

    def get_user_by_email(self, email: str) -> Optional[Dict[str, Any]]:
        with self.get_connection() as conn:
            cur = conn.execute(
                "SELECT username, email, role FROM users WHERE LOWER(email) = LOWER(?)",
                (email.strip(),),
            )
            row = cur.fetchone()
            return dict(row) if row else None

    def create_user(self, username: str, email: str, password_hash: str, role: str = "operator") -> Dict[str, Any]:
        now_ms = int(time.time() * 1000)
        uname = username.strip()
        mail = email.strip().lower()
        with self.get_connection() as conn:
            conn.execute(
                "INSERT INTO users (username, email, password_hash, role, created_at_ms) VALUES (?, ?, ?, ?, ?)",
                (uname, mail, password_hash, role, now_ms),
            )
            conn.commit()
        return {"username": uname, "email": mail, "role": role, "created_at_ms": now_ms}


    # --- TELEMETRY & HOT STATE ---
    def record_telemetry_point(self, point: Dict[str, Any], forecast: Dict[str, Any]):
        rec_ms = point["recorded_at_ms"]
        hr_bucket = int(rec_ms // 3600000)
        dt = time.gmtime(hr_bucket * 3600)
        label = f"{dt.tm_hour:02d}:00"

        with self.get_connection() as conn:
            conn.execute("""
                INSERT INTO telemetry_logs (
                    seq, device_id, node_id, recorded_at_ms, cargo_temp_c, ambient_temp_c,
                    humidity_pct, co2_ppm, voc_alcohol, lat, lng, altitude_m, speed_kmh, heading_deg, satellites,
                    location_accuracy_m, network_rssi_dbm, lte_csq, node_rssi_dbm,
                    node_connected, door_status, tamper, battery_pct, compressor_active,
                    distance_km, address, sub_area, geofence_name, geofence_inside
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """, (
                point["seq"], point["device_id"], point["node_id"], point["recorded_at_ms"],
                point["cargo_temp_c"], point["ambient_temp_c"], point["humidity_pct"],
                point.get("co2_ppm"), point.get("voc_alcohol"),
                point["lat"], point["lng"], point.get("altitude_m", 542), point["speed_kmh"],
                point["heading_deg"], point.get("satellites", 12), point.get("location_accuracy_m", 2.8),
                point["network_rssi_dbm"], point["lte_csq"],
                point["node_rssi_dbm"] if point.get("node_rssi_dbm") is not None else -65,
                1 if point.get("node_connected", True) else 0, point["door_status"],
                1 if point.get("tamper", False) else 0, point["battery_pct"],
                1 if point.get("compressor_active", True) else 0, point["distance_km"],
                point["address"], point["sub_area"], point.get("geofence_name"),
                1 if point.get("geofence_inside", False) else 0
            ))

            conn.execute("""
                INSERT INTO device_latest_state (
                    device_id, seq, recorded_at_ms, cargo_temp_c, ambient_temp_c, humidity_pct,
                    co2_ppm, voc_alcohol,
                    lat, lng, altitude_m, speed_kmh, heading_deg, satellites, location_accuracy_m,
                    network_rssi_dbm, lte_csq, node_rssi_dbm, node_connected, door_status, tamper,
                    battery_pct, compressor_active, distance_km, address, sub_area,
                    geofence_name, geofence_inside, predicted_temp_30m_c, excursion_risk_pct,
                    health_score, history_temps_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(device_id) DO UPDATE SET
                    seq = excluded.seq,
                    recorded_at_ms = excluded.recorded_at_ms,
                    cargo_temp_c = excluded.cargo_temp_c,
                    ambient_temp_c = excluded.ambient_temp_c,
                    humidity_pct = excluded.humidity_pct,
                    co2_ppm = excluded.co2_ppm,
                    voc_alcohol = excluded.voc_alcohol,
                    lat = excluded.lat,
                    lng = excluded.lng,
                    altitude_m = excluded.altitude_m,
                    speed_kmh = excluded.speed_kmh,
                    heading_deg = excluded.heading_deg,
                    satellites = excluded.satellites,
                    location_accuracy_m = excluded.location_accuracy_m,
                    network_rssi_dbm = excluded.network_rssi_dbm,
                    lte_csq = excluded.lte_csq,
                    node_rssi_dbm = excluded.node_rssi_dbm,
                    node_connected = excluded.node_connected,
                    door_status = excluded.door_status,
                    tamper = excluded.tamper,
                    battery_pct = excluded.battery_pct,
                    compressor_active = excluded.compressor_active,
                    distance_km = excluded.distance_km,
                    address = excluded.address,
                    sub_area = excluded.sub_area,
                    geofence_name = excluded.geofence_name,
                    geofence_inside = excluded.geofence_inside,
                    predicted_temp_30m_c = excluded.predicted_temp_30m_c,
                    excursion_risk_pct = excluded.excursion_risk_pct,
                    health_score = excluded.health_score,
                    history_temps_json = excluded.history_temps_json
            """, (
                point["device_id"], point["seq"], point["recorded_at_ms"],
                point["cargo_temp_c"], point["ambient_temp_c"], point["humidity_pct"],
                point.get("co2_ppm"), point.get("voc_alcohol"),
                point["lat"], point["lng"], point.get("altitude_m", 542), point["speed_kmh"],
                point["heading_deg"], point.get("satellites", 12), point.get("location_accuracy_m", 2.8),
                point["network_rssi_dbm"], point["lte_csq"],
                point["node_rssi_dbm"] if point.get("node_rssi_dbm") is not None else -65,
                1 if point.get("node_connected", True) else 0, point["door_status"],
                1 if point.get("tamper", False) else 0, point["battery_pct"],
                1 if point.get("compressor_active", True) else 0, point["distance_km"],
                point["address"], point["sub_area"], point.get("geofence_name"),
                1 if point.get("geofence_inside", False) else 0,
                forecast.get("predicted_temp_30m_c"), forecast.get("excursion_risk_pct", 0),
                forecast.get("health_score", 96), json.dumps(forecast.get("history_temps", []))
            ))

            temp = point["cargo_temp_c"]
            if temp is not None:
                conn.execute("""
                    INSERT INTO temp_rollups_hourly (bucket_epoch_hr, label, sum_temp, min_temp, max_temp, readings_count)
                    VALUES (?, ?, ?, ?, ?, 1)
                    ON CONFLICT(bucket_epoch_hr) DO UPDATE SET
                        sum_temp = temp_rollups_hourly.sum_temp + excluded.sum_temp,
                        min_temp = MIN(temp_rollups_hourly.min_temp, excluded.min_temp),
                        max_temp = MAX(temp_rollups_hourly.max_temp, excluded.max_temp),
                        readings_count = temp_rollups_hourly.readings_count + 1
                """, (hr_bucket, label, temp, temp, temp))

            conn.commit()

        if self._total_db_rows_cache > 0:
            self._total_db_rows_cache += 1

    def get_fleet_rows(self, owner_username: Optional[str] = None) -> List[Dict[str, Any]]:
        self.check_and_auto_close_inactive_trips()
        now_ms = int(time.time() * 1000)
        where_clause = "WHERE d.owner_username = ?" if owner_username else ""
        params = (owner_username,) if owner_username else ()
        with self.get_connection() as conn:
            cursor = conn.execute(f"""
                SELECT
                    d.device_id, d.node_id, d.imei, d.vehicle_name, d.cargo_type, d.target_min_c, d.target_max_c,
                    d.owner_username,
                    s.seq, s.recorded_at_ms, s.cargo_temp_c, s.ambient_temp_c, s.lat, s.lng,
                    s.speed_kmh, s.heading_deg, s.location_accuracy_m, s.network_rssi_dbm, s.door_status, s.tamper,
                    s.compressor_active, s.distance_km, s.address, s.geofence_name,
                    s.predicted_temp_30m_c, s.excursion_risk_pct, s.health_score, s.history_temps_json,
                    s.node_connected, s.node_rssi_dbm
                FROM devices d
                JOIN device_latest_state s ON d.device_id = s.device_id
                {where_clause}
                ORDER BY d.device_id ASC
            """, params)
            rows = cursor.fetchall()

        result = []
        for row in rows:
            r = dict(row)
            last_seen_ms = int(r["recorded_at_ms"] or 0)
            if last_seen_ms == 0:
                age_sec = 9999999
                is_online = False
                last_seen_str = "Never"
                speed = 0.0
                operational_state = "OFFLINE"
                status = "Standby"
            else:
                age_sec = max(0, int((now_ms - last_seen_ms) / 1000))
                is_online = age_sec <= 300
                raw_speed = float(r["speed_kmh"]) if r["speed_kmh"] is not None else 0.0
                # If vehicle is offline or stationary, report 0.0 km/h rather than stale movement speed
                speed = 0.0 if not is_online else raw_speed
                operational_state = "OFFLINE" if not is_online else ("IN_TRANSIT" if speed >= 2.0 else "AT_STOP")
                door = "OPEN" if str(r["door_status"]) == "OPEN" else "SEALED"
                tamper = bool(r["tamper"])
                raw_temp = r["cargo_temp_c"]
                temp = float(raw_temp) if raw_temp is not None else None
                min_c = float(r["target_min_c"])
                max_c = float(r["target_max_c"])

                if not is_online:
                    status = "WARNING"
                elif door == "OPEN" or tamper:
                    status = "EXCURSION"
                elif temp is not None:
                    if temp > max_c or temp < min_c:
                        status = "EXCURSION"
                    elif temp >= max_c - 1.0 or temp <= min_c + 0.5:
                        status = "WARNING"
                    else:
                        status = "OPTIMAL"
                else:
                    status = "OPTIMAL"

                if age_sec < 3:
                    last_seen_str = "Just now"
                elif age_sec < 60:
                    last_seen_str = f"{age_sec}s ago"
                elif age_sec < 3600:
                    last_seen_str = f"{age_sec // 60}m ago"
                else:
                    last_seen_str = f"{age_sec // 3600}h ago"

            raw_temp = r["cargo_temp_c"]
            temp = float(raw_temp) if (is_online and raw_temp is not None) else None
            min_c = float(r["target_min_c"])
            max_c = float(r["target_max_c"])
            door = "OPEN" if str(r["door_status"]) == "OPEN" else ("SEALED" if str(r["door_status"]) == "SEALED" else "Standby")
            tamper = bool(r["tamper"])

            health_score = float(r["health_score"]) if r["health_score"] is not None else 100.0
            health_rating = "GOOD" if health_score >= 85 else ("FAIR" if health_score >= 65 else ("POOR" if health_score >= 45 else "CRITICAL"))

            try:
                history_temps = json.loads(str(r["history_temps_json"] or "[]")) if is_online else []
            except Exception:
                history_temps = [temp] if temp is not None else []

            node_conn_raw = r.get("node_connected")
            node_connected = bool(int(node_conn_raw)) if node_conn_raw is not None else False
            node_rssi = int(r["node_rssi_dbm"]) if r.get("node_rssi_dbm") is not None else None

            lat_val = float(r["lat"]) if r.get("lat") is not None else None
            lng_val = float(r["lng"]) if r.get("lng") is not None else None
            amb_val = float(r["ambient_temp_c"]) if (is_online and r.get("ambient_temp_c") is not None) else None

            result.append({
                "device_id": str(r["device_id"]),
                "node_id": str(r["node_id"]),
                "imei": str(r["imei"]) if r.get("imei") else None,
                "location_accuracy_m": float(r["location_accuracy_m"]) if r.get("location_accuracy_m") is not None else None,
                "vehicle_name": str(r["vehicle_name"]),
                "cargo_type": str(r["cargo_type"]),
                "current_temp_c": temp,
                "ambient_temp_c": amb_val,
                "target_min_c": min_c,
                "target_max_c": max_c,
                "lat": lat_val,
                "lng": lng_val,
                "speed_kmh": speed,
                "heading_deg": int(r["heading_deg"] or 0),
                "network_rssi_dbm": int(r["network_rssi_dbm"] or -99),
                "node_connected": node_connected,
                "node_rssi_dbm": node_rssi,
                "connectivity": "ONLINE" if is_online else "OFFLINE",
                "operational_state": operational_state,
                "security": door,
                "tamper": tamper,
                "status": status,
                "health_score": health_score,
                "health_rating": health_rating,
                "predicted_temp_30m_c": float(r["predicted_temp_30m_c"]) if (is_online and r.get("predicted_temp_30m_c") is not None) else None,
                "excursion_risk_pct": float(r["excursion_risk_pct"] or 0.0) if is_online else 0.0,
                "distance_km": float(r["distance_km"] or 0.0),
                "address": str(r["address"] or "Awaiting Telemetry"),
                "geofence_name": str(r["geofence_name"]) if r.get("geofence_name") else None,
                "last_seen_ms": last_seen_ms,
                "last_seen_str": last_seen_str,
                "packet_age_sec": age_sec,
                "seq": int(r["seq"] or 0),
                "compressor_active": bool(r.get("compressor_active")),
                "history_temps": history_temps
            })
        return result

    def get_fleet_overview(self, owner_username: Optional[str] = None) -> Dict[str, Any]:
        t_start = time.perf_counter()
        fleet_rows = self.get_fleet_rows(owner_username=owner_username)
        owned_ids = [r["device_id"] for r in fleet_rows]

        with self.get_connection() as conn:
            if owner_username is not None:
                if not owned_ids:
                    active_alerts = 0
                    critical_alerts = 0
                    recent_alerts_raw = []
                else:
                    placeholders = ", ".join(["?"] * len(owned_ids))
                    cur_alerts = conn.execute(f"""
                        SELECT
                            SUM(CASE WHEN status = 'Active' THEN 1 ELSE 0 END) AS active_count,
                            SUM(CASE WHEN status = 'Active' AND severity = 'CRITICAL' THEN 1 ELSE 0 END) AS critical_count
                        FROM alerts
                        WHERE device_id IN ({placeholders})
                    """, tuple(owned_ids))
                    alert_counts = cur_alerts.fetchone()
                    active_alerts = int(alert_counts["active_count"] or 0)
                    critical_alerts = int(alert_counts["critical_count"] or 0)

                    cur_recent_alerts = conn.execute(
                        f"SELECT * FROM alerts WHERE device_id IN ({placeholders}) ORDER BY created_at_ms DESC LIMIT 10",
                        tuple(owned_ids),
                    )
                    recent_alerts_raw = [dict(r) for r in cur_recent_alerts.fetchall()]
            else:
                cur_alerts = conn.execute("""
                    SELECT
                        SUM(CASE WHEN status = 'Active' THEN 1 ELSE 0 END) AS active_count,
                        SUM(CASE WHEN status = 'Active' AND severity = 'CRITICAL' THEN 1 ELSE 0 END) AS critical_count
                    FROM alerts
                """)
                alert_counts = cur_alerts.fetchone()
                active_alerts = int(alert_counts["active_count"] or 0)
                critical_alerts = int(alert_counts["critical_count"] or 0)

                cur_recent_alerts = conn.execute("SELECT * FROM alerts ORDER BY created_at_ms DESC LIMIT 10")
                recent_alerts_raw = [dict(r) for r in cur_recent_alerts.fetchall()]

            cur_rollups = conn.execute("""
                SELECT bucket_epoch_hr, label, sum_temp, min_temp, max_temp, readings_count
                FROM temp_rollups_hourly
                ORDER BY bucket_epoch_hr DESC
                LIMIT 24
            """)
            rollups_raw = [dict(r) for r in cur_rollups.fetchall()]

            now_sec = time.time()
            if (now_sec - self._total_db_rows_cache_ts < 30.0) and self._total_db_rows_cache > 0:
                total_db_rows = self._total_db_rows_cache
            else:
                if self.is_postgres:
                    cur_cnt = conn.execute("SELECT COALESCE(reltuples::BIGINT, 0) AS cnt FROM pg_class WHERE relname = 'telemetry_logs'")
                    row_val = cur_cnt.fetchone()
                    val = int(row_val["cnt"] or 0) if row_val else 0
                    if val <= 0:
                        cur_cnt2 = conn.execute("SELECT COUNT(*) AS cnt FROM telemetry_logs")
                        val = int(cur_cnt2.fetchone()["cnt"] or 0)
                    total_db_rows = val
                else:
                    cur_cnt = conn.execute("SELECT COUNT(*) AS cnt FROM telemetry_logs")
                    total_db_rows = int(cur_cnt.fetchone()["cnt"] or 0)
                self._total_db_rows_cache = total_db_rows
                self._total_db_rows_cache_ts = now_sec

        t_end = time.perf_counter()
        query_latency_ms = round((t_end - t_start) * 1000, 3)
        self.track_latency(query_latency_ms)

        # Cache trips_overview for 10 seconds to avoid running trip aggregations on every 1Hz tick
        if owner_username is not None:
            owned_set = set(owned_ids)
            trips = [t for t in self.get_trips() if t.get("device_id") in owned_set][:8]
        else:
            now_ov = time.time()
            if not hasattr(self, "_trips_ov_cache") or (now_ov - getattr(self, "_trips_ov_cache_ts", 0.0)) > 10.0:
                self._trips_ov_cache = self.get_trips()[:8]
                self._trips_ov_cache_ts = now_ov
            trips = self._trips_ov_cache

        total_vehicles = len(fleet_rows)
        in_transit = sum(1 for r in fleet_rows if r["operational_state"] == "IN_TRANSIT")
        at_stop = sum(1 for r in fleet_rows if r["operational_state"] == "AT_STOP")
        offline = sum(1 for r in fleet_rows if r["operational_state"] == "OFFLINE")

        health_buckets = {
            "good": sum(1 for r in fleet_rows if r["health_rating"] == "GOOD"),
            "fair": sum(1 for r in fleet_rows if r["health_rating"] == "FAIR"),
            "poor": sum(1 for r in fleet_rows if r["health_rating"] == "POOR"),
            "critical": sum(1 for r in fleet_rows if r["health_rating"] == "CRITICAL")
        }
        avg_health = round(sum(r["health_score"] for r in fleet_rows) / total_vehicles) if total_vehicles > 0 else 100
        fleet_health_rating = "GOOD" if avg_health >= 85 else ("FAIR" if avg_health >= 65 else ("POOR" if avg_health >= 45 else "CRITICAL"))

        trend = []
        for b in reversed(rollups_raw):
            trend.append({
                "label": b["label"],
                "avg_temp_c": round(b["sum_temp"] / max(1, b["readings_count"]), 2),
                "min_temp_c": round(float(b["min_temp"]), 2),
                "max_temp_c": round(float(b["max_temp"]), 2),
                "readings_count": int(b["readings_count"])
            })

        recent_alerts = []
        for a in recent_alerts_raw:
            ts_ms = int(a["created_at_ms"])
            tm = time.localtime(ts_ms / 1000)
            recent_alerts.append({
                "alert_id": str(a["alert_id"]),
                "device_id": str(a["device_id"]),
                "alert_type": str(a["alert_type"]),
                "message": str(a["message"]),
                "severity": str(a["severity"]),
                "ai_analysis": str(a.get("ai_analysis") or ""),
                "status": str(a["status"]),
                "created_at_ms": ts_ms,
                "time_str": time.strftime("%H:%M:%S", tm)
            })

        return {
            "kpis": {
                "total_vehicles": total_vehicles,
                "in_transit": in_transit,
                "at_stop": at_stop,
                "offline": offline,
                "active_alerts": active_alerts,
                "critical_alerts": critical_alerts,
                "fleet_health_score": avg_health,
                "fleet_health_rating": fleet_health_rating
            },
            "fleet_health": health_buckets,
            "fleet_table": fleet_rows,
            "trips_overview": {
                "total": len(trips),
                "completed": sum(1 for t in trips if t.get("status") == "COMPLETED"),
                "in_progress": sum(1 for t in trips if t.get("status") == "IN_PROGRESS"),
                "delayed": sum(1 for t in trips if t.get("status") == "DELAYED"),
                "routes": trips
            },
            "temperature_trend_24h": trend,
            "recent_alerts": recent_alerts,
            "query_latency_ms": query_latency_ms,
            "total_db_rows": total_db_rows
        }

    def get_device_telemetry_history(
        self,
        device_id: str,
        limit: int = 60,
        from_ms: Optional[int] = None,
        to_ms: Optional[int] = None
    ) -> List[Dict[str, Any]]:
        clauses = ["device_id = ?"]
        params: List[Any] = [device_id]
        if from_ms is not None:
            clauses.append("recorded_at_ms >= ?")
            params.append(from_ms)
        if to_ms is not None:
            clauses.append("recorded_at_ms <= ?")
            params.append(to_ms)
        params.append(limit)

        sql = f"""
            SELECT
                seq, device_id, node_id, recorded_at_ms, cargo_temp_c, ambient_temp_c, humidity_pct,
                co2_ppm, voc_alcohol,
                lat, lng, altitude_m, speed_kmh, heading_deg, satellites, location_accuracy_m,
                network_rssi_dbm, lte_csq, node_rssi_dbm, node_connected, door_status, tamper,
                battery_pct, compressor_active, distance_km, address, sub_area, geofence_name, geofence_inside
            FROM telemetry_logs
            WHERE {' AND '.join(clauses)}
            ORDER BY recorded_at_ms DESC
            LIMIT ?
        """
        with self.get_connection() as conn:
            cursor = conn.execute(sql, params)
            rows = cursor.fetchall()

        result = []
        for row in rows:
            r = dict(row)
            ts_ms = int(r["recorded_at_ms"])
            result.append({
                "seq": int(r.get("seq") or 0),
                "device_id": str(r["device_id"]),
                "node_id": str(r["node_id"]),
                "recorded_at_ms": ts_ms,
                "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ts_ms / 1000)) if ts_ms > 0 else "Never",
                "cargo_temp_c": float(r["cargo_temp_c"]) if r.get("cargo_temp_c") is not None else None,
                "ambient_temp_c": float(r["ambient_temp_c"]) if r.get("ambient_temp_c") is not None else None,
                "humidity_pct": float(r["humidity_pct"]) if r.get("humidity_pct") is not None else None,
                "co2_ppm": float(r["co2_ppm"]) if r.get("co2_ppm") is not None else None,
                "voc_alcohol": float(r["voc_alcohol"]) if r.get("voc_alcohol") is not None else None,
                "lat": float(r["lat"]) if r.get("lat") is not None else None,
                "lng": float(r["lng"]) if r.get("lng") is not None else None,
                "altitude_m": float(r["altitude_m"]) if r.get("altitude_m") is not None else None,
                "speed_kmh": float(r["speed_kmh"]) if r.get("speed_kmh") is not None else 0.0,
                "heading_deg": int(r.get("heading_deg") or 0),
                "satellites": int(r.get("satellites") or 0),
                "location_accuracy_m": float(r["location_accuracy_m"]) if r.get("location_accuracy_m") is not None else None,
                "network_rssi_dbm": int(r.get("network_rssi_dbm") or -99),
                "lte_csq": int(r.get("lte_csq") or 0),
                "node_rssi_dbm": int(r["node_rssi_dbm"]) if r.get("node_rssi_dbm") is not None else None,
                "node_connected": bool(int(r["node_connected"])) if r.get("node_connected") is not None else False,
                "door_status": str(r.get("door_status") or "Standby"),
                "tamper": bool(r.get("tamper", False)),
                "battery_pct": float(r["battery_pct"]) if r.get("battery_pct") is not None else None,
                "compressor_active": bool(r.get("compressor_active", False)),
                "distance_km": float(r.get("distance_km") or 0.0),
                "address": str(r.get("address") or "Awaiting Telemetry"),
                "sub_area": str(r.get("sub_area") or ""),
                "geofence_name": str(r["geofence_name"]) if r.get("geofence_name") else None,
                "geofence_inside": bool(r.get("geofence_inside", False))
            })
        return list(reversed(result))

    def get_latest_packet(self, device_id: str) -> Optional[Dict[str, Any]]:
        with self.get_connection() as conn:
            cur = conn.execute("SELECT * FROM device_latest_state WHERE device_id = ?", (device_id,))
            row = cur.fetchone()
            if row:
                r = dict(row)
                ts_ms = int(r["recorded_at_ms"])
                node_conn_raw = r.get("node_connected")
                return {
                    "seq": int(r.get("seq") or 0),
                    "device_id": str(r["device_id"]),
                    "node_id": str(r.get("node_id") or "NODE-001"),
                    "recorded_at_ms": ts_ms,
                    "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ts_ms / 1000)) if ts_ms > 0 else "Never",
                    "cargo_temp_c": float(r["cargo_temp_c"]) if r.get("cargo_temp_c") is not None else None,
                    "ambient_temp_c": float(r["ambient_temp_c"]) if r.get("ambient_temp_c") is not None else None,
                    "humidity_pct": float(r["humidity_pct"]) if r.get("humidity_pct") is not None else None,
                    "co2_ppm": float(r["co2_ppm"]) if r.get("co2_ppm") is not None else None,
                    "voc_alcohol": float(r["voc_alcohol"]) if r.get("voc_alcohol") is not None else None,
                    "lat": float(r["lat"]) if r.get("lat") is not None else None,
                    "lng": float(r["lng"]) if r.get("lng") is not None else None,
                    "altitude_m": float(r["altitude_m"]) if r.get("altitude_m") is not None else None,
                    "speed_kmh": float(r["speed_kmh"]) if r.get("speed_kmh") is not None else 0.0,
                    "heading_deg": int(r.get("heading_deg") or 0),
                    "satellites": int(r.get("satellites") or 0),
                    "location_accuracy_m": float(r["location_accuracy_m"]) if r.get("location_accuracy_m") is not None else None,
                    "network_rssi_dbm": int(r.get("network_rssi_dbm") or -99),
                    "lte_csq": int(r.get("lte_csq") or 0),
                    "node_rssi_dbm": int(r["node_rssi_dbm"]) if r.get("node_rssi_dbm") is not None else None,
                    "node_connected": bool(int(node_conn_raw)) if node_conn_raw is not None else False,
                    "door_status": str(r.get("door_status") or "Standby"),
                    "tamper": bool(r.get("tamper", False)),
                    "battery_pct": float(r["battery_pct"]) if r.get("battery_pct") is not None else None,
                    "compressor_active": bool(r.get("compressor_active", False)),
                    "distance_km": float(r.get("distance_km") or 0.0),
                    "address": str(r.get("address") or "Awaiting Telemetry"),
                    "sub_area": str(r.get("sub_area") or ""),
                    "geofence_name": str(r["geofence_name"]) if r.get("geofence_name") else None,
                    "geofence_inside": bool(r.get("geofence_inside", False))
                }
        history = self.get_device_telemetry_history(device_id, limit=1)
        return history[-1] if history else None


# Global database instance
coldchain_db = ColdChainDatabase()
