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

try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass

try:
    import psycopg2
    from psycopg2.extras import RealDictCursor, Json
    from psycopg2.pool import SimpleConnectionPool
except ImportError:
    psycopg2 = None

# Locate coldchain.sqlite in frontend_2.0/data or local backend
BASE_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
FRONTEND_DB = os.path.join(BASE_DIR, "frontend_2.0", "data", "coldchain.sqlite")
BACKEND_DB = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "coldchain.sqlite")
FALLBACK_DB = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "tracx_fleet.db")
SCHEMA_POSTGRES_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "schema_postgres.sql")

if os.path.exists(FRONTEND_DB):
    DEFAULT_DB_PATH = FRONTEND_DB
elif os.path.exists(BACKEND_DB):
    DEFAULT_DB_PATH = BACKEND_DB
else:
    DEFAULT_DB_PATH = FRONTEND_DB  # Will be created if directory exists


def _haversine_meters(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Calculates geodesic distance between two GPS coordinates in meters."""
    R = 6371000.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2.0) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2.0) ** 2
    return 2.0 * R * math.atan2(math.sqrt(a), math.sqrt(1.0 - a))


def calculate_haynes_mkt_celsius(temperatures_c: List[float]) -> Optional[float]:
    """
    Computes thermodynamic Mean Kinetic Temperature (MKT) according to WHO TRS 961 Annex 9
    and USP <1079> standards using the Haynes equation:
    Tk = (dH / R) / (-ln( (1/n) * sum(exp(-dH / (R * Ti))) ))
    where dH / R = 10,000 K (activation energy Ea = 83.144 kJ/mol).
    """
    valid = [float(t) for t in temperatures_c if t is not None and not math.isnan(float(t))]
    if not valid:
        return None
    if len(valid) == 1:
        return round(valid[0], 2)
    DH_OVER_R = 10000.0
    try:
        sum_exp = sum(math.exp(-DH_OVER_R / (t + 273.15)) for t in valid)
        mean_exp = sum_exp / len(valid)
        if mean_exp <= 0.0:
            return round(sum(valid) / len(valid), 2)
        tk = DH_OVER_R / (-math.log(mean_exp))
        return round(tk - 273.15, 2)
    except Exception:
        return round(sum(valid) / len(valid), 2)


class PostgresCursorWrapper:
    """Wraps psycopg2 cursor to mirror sqlite3 cursor semantics (row dicts & lastrowid)."""
    def __init__(self, cursor):
        self.cursor = cursor
        self.lastrowid = None

    def execute(self, sql: str, params: Any = None):
        adapted = sql.replace("?", "%s")
        if "MIN(" in adapted.upper() or "MAX(" in adapted.upper():
            adapted = re.sub(r'\bMIN\s*\(\s*([^,()]+)\s*,\s*([^,()]+)\s*\)', r'LEAST(\1, \2)', adapted, flags=re.IGNORECASE)
            adapted = re.sub(r'\bMAX\s*\(\s*([^,()]+)\s*,\s*([^,()]+)\s*\)', r'GREATEST(\1, \2)', adapted, flags=re.IGNORECASE)

        if "INSERT OR IGNORE INTO" in adapted.upper():
            adapted = adapted.replace("INSERT OR IGNORE INTO", "INSERT INTO").replace("insert or ignore into", "INSERT INTO")
            if "ON CONFLICT" not in adapted.upper():
                adapted = adapted.rstrip().rstrip(";") + " ON CONFLICT DO NOTHING;"

        if ("INSERT INTO geofences" in adapted or "INSERT INTO registered_mobile_devices" in adapted) and "RETURNING" not in adapted.upper():
            adapted = adapted.rstrip().rstrip(";") + " RETURNING id;"
            self.cursor.execute(adapted, params or ())
            row = self.cursor.fetchone()
            if row:
                self.lastrowid = row.get("id") if isinstance(row, dict) else row[0]
            return self

        self.cursor.execute(adapted, params or ())
        return self

    def fetchone(self):
        row = self.cursor.fetchone()
        return dict(row) if row is not None else None

    def fetchall(self):
        rows = self.cursor.fetchall()
        return [dict(r) for r in rows]

    @property
    def rowcount(self):
        return self.cursor.rowcount

    def close(self):
        self.cursor.close()


class PostgresConnectionWrapper:
    """Context-managed connection wrapper providing conn.execute() and commit semantics."""
    def __init__(self, conn, pool=None):
        self.conn = conn
        self.pool = pool
        self._cur = None

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_val, exc_tb):
        if self._cur:
            try:
                self._cur.close()
            except Exception:
                pass
        if exc_type:
            self.conn.rollback()
        else:
            self.conn.commit()
        if self.pool:
            self.pool.putconn(self.conn)
        else:
            self.conn.close()

    def execute(self, sql: str, params: Any = None):
        self._cur = PostgresCursorWrapper(self.conn.cursor(cursor_factory=RealDictCursor))
        self._cur.execute(sql, params)
        return self._cur

    def executescript(self, sql_script: str):
        cur = self.conn.cursor()
        cur.execute(sql_script)
        cur.close()
        self.conn.commit()

    def commit(self):
        self.conn.commit()

    def rollback(self):
        self.conn.rollback()


def sqlite_row_factory(cursor, row):
    d = {col[0]: row[idx] for idx, col in enumerate(cursor.description)}
    class RowDict(dict):
        def __getitem__(self, key):
            if isinstance(key, int):
                return row[key]
            return super().__getitem__(key)
    return RowDict(d)

