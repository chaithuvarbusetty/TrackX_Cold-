"""
==============================================================================
FILE: websocket.py
PURPOSE:
Real-time WebSocket Connection Manager for ColdChain Fleet & Telemetry CMS.
Streams 1Hz vehicle kinematics, thermal forecasts, and instant safety alerts
to connected frontend dashboards with per-client selected device routing.
==============================================================================
"""

import json
import time
import logging
from typing import List, Dict, Any
from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from ..core.auth import SESSION_COOKIE_NAME, verify_session_token, scope_owner
from ..database.coldchain_db import coldchain_db
from ..services.coldchain_engine import coldchain_engine, compute_thermal_forecast

logger = logging.getLogger("coldchain.websocket")
websocket_router = APIRouter(tags=["WebSocket"])


class WebSocketManager:
    def __init__(self):
        self.active_connections: Dict[WebSocket, Dict[str, str]] = {}  # ws -> {device_id, username, role}

    async def connect(self, ws: WebSocket, username: str = "admin", role: str = "admin"):
        await ws.accept()
        user_info = {"username": username, "role": role}
        owner = scope_owner(user_info)
        overview = coldchain_db.get_fleet_overview(owner_username=owner)
        fleet = overview.get("fleet_table", [])
        default_dev = fleet[0]["device_id"] if fleet else "GW-001"
        self.active_connections[ws] = {
            "device_id": default_dev,
            "username": username,
            "role": role,
        }
        logger.info(f"WebSocket client connected ({username}/{role}). Total clients: {len(self.active_connections)}")

        init_msg = {
            "type": "INITIAL_FLEET_STATE",
            "server_ts_ms": int(time.time() * 1000),
            "query_latency_ms": overview.get("query_latency_ms", 0.1),
            "fleet": fleet,
        }
        try:
            await ws.send_text(json.dumps(init_msg))
        except Exception as e:
            logger.warning(f"Failed to send initial fleet state: {e}")

    def disconnect(self, ws: WebSocket):
        if ws in self.active_connections:
            del self.active_connections[ws]
            logger.info(f"WebSocket client disconnected. Total clients: {len(self.active_connections)}")

    def set_client_device(self, ws: WebSocket, device_id: str):
        if ws in self.active_connections:
            self.active_connections[ws]["device_id"] = device_id

    async def broadcast_fleet_sync(self):
        dead_sockets: List[WebSocket] = []
        overview_cache: Dict[Optional[str], Dict[str, Any]] = {}
        now_ms = int(time.time() * 1000)
        for ws, meta in list(self.active_connections.items()):
            owner = scope_owner(meta)
            if owner not in overview_cache:
                overview_cache[owner] = coldchain_db.get_fleet_overview(owner_username=owner)
            ov = overview_cache[owner]
            try:
                await ws.send_text(json.dumps({
                    "type": "INITIAL_FLEET_STATE",
                    "server_ts_ms": now_ms,
                    "query_latency_ms": ov.get("query_latency_ms", 0.1),
                    "fleet": ov.get("fleet_table", []),
                }))
            except Exception:
                dead_sockets.append(ws)
        for ws in dead_sockets:
            self.disconnect(ws)

    async def broadcast(self, message: Dict[str, Any]):
        dead_sockets: List[WebSocket] = []
        msg_type = message.get("type")
        is_tick = msg_type == "TELEMETRY_TICK" and "tick" in message
        packet_cache: Dict[str, Any] = {}
        forecast_cache: Dict[str, Any] = {}
        overview_cache: Dict[Optional[str], Dict[str, Any]] = {}

        for ws, meta in list(self.active_connections.items()):
            selected_dev = meta["device_id"]
            owner = scope_owner(meta)
            try:
                if is_tick:
                    if owner is not None:
                        if owner not in overview_cache:
                            overview_cache[owner] = coldchain_db.get_fleet_overview(owner_username=owner)
                        ov = overview_cache[owner]
                        owned_ids = {r["device_id"] for r in ov.get("fleet_table", [])}
                        tick_payload = {
                            "type": "TELEMETRY_TICK",
                            "server_ts_ms": message.get("server_ts_ms"),
                            "query_latency_ms": ov.get("query_latency_ms", 0.1),
                            "tick": {
                                "kpis": ov["kpis"],
                                "fleet_health": ov["fleet_health"],
                                "updates": ov["fleet_table"],
                            },
                        }
                        if selected_dev in owned_ids:
                            if selected_dev not in packet_cache:
                                packet_cache[selected_dev] = coldchain_db.get_latest_packet(selected_dev)
                                dev = coldchain_db.get_device(selected_dev)
                                t_min = float(dev["target_min_c"]) if dev else 2.0
                                t_max = float(dev["target_max_c"]) if dev else 8.0
                                hist = coldchain_db.get_device_telemetry_history(selected_dev, limit=30)
                                samples = [
                                    {
                                        "recorded_at_ms": p["recorded_at_ms"],
                                        "cargo_temp_c": p["cargo_temp_c"],
                                        "ambient_temp_c": p.get("ambient_temp_c"),
                                        "door_status": p.get("door_status"),
                                        "compressor_active": p.get("compressor_active"),
                                    }
                                    for p in hist
                                ]
                                forecast_cache[selected_dev] = compute_thermal_forecast(samples, t_min, t_max)
                            tick_payload["tick"]["selected_packet"] = packet_cache[selected_dev]
                            tick_payload["tick"]["selected_forecast"] = forecast_cache[selected_dev]
                        await ws.send_text(json.dumps(tick_payload))
                        continue

                    if selected_dev not in packet_cache:
                        packet_cache[selected_dev] = coldchain_db.get_latest_packet(selected_dev)
                        dev = coldchain_db.get_device(selected_dev)
                        t_min = float(dev["target_min_c"]) if dev else 2.0
                        t_max = float(dev["target_max_c"]) if dev else 8.0
                        hist = coldchain_db.get_device_telemetry_history(selected_dev, limit=30)
                        samples = [
                            {
                                "recorded_at_ms": p["recorded_at_ms"],
                                "cargo_temp_c": p["cargo_temp_c"],
                                "ambient_temp_c": p.get("ambient_temp_c"),
                                "door_status": p.get("door_status"),
                                "compressor_active": p.get("compressor_active"),
                            }
                            for p in hist
                        ]
                        forecast_cache[selected_dev] = compute_thermal_forecast(samples, t_min, t_max)
                    dev_packet = packet_cache[selected_dev]
                    tick_payload = dict(message)
                    tick_payload["tick"] = dict(message["tick"])
                    tick_payload["tick"]["selected_packet"] = dev_packet
                    tick_payload["tick"]["selected_forecast"] = forecast_cache[selected_dev]
                    await ws.send_text(json.dumps(tick_payload))
                else:
                    if owner is not None and msg_type in ("ALERT_NEW", "ALERT_UPDATED") and "alert" in message:
                        if owner not in overview_cache:
                            overview_cache[owner] = coldchain_db.get_fleet_overview(owner_username=owner)
                        owned_ids = {r["device_id"] for r in overview_cache[owner].get("fleet_table", [])}
                        if message["alert"].get("device_id") not in owned_ids:
                            continue
                    await ws.send_text(json.dumps(message))
            except Exception:
                dead_sockets.append(ws)

        for ws in dead_sockets:
            self.disconnect(ws)


manager = WebSocketManager()
coldchain_engine.register_broadcast_callback(manager.broadcast)


@websocket_router.websocket("/ws/telemetry")
async def websocket_telemetry_endpoint(websocket: WebSocket):
    token = websocket.cookies.get(SESSION_COOKIE_NAME)
    payload = verify_session_token(token)
    if not payload:
        await websocket.close(code=1008)
        return
    await manager.connect(
        websocket,
        username=str(payload.get("sub") or "admin"),
        role=str(payload.get("role") or "operator"),
    )
    try:
        while True:
            raw_text = await websocket.receive_text()
            try:
                data = json.loads(raw_text)
                if data.get("type") == "SELECT_DEVICE" and data.get("device_id"):
                    manager.set_client_device(websocket, data["device_id"])
            except Exception:
                pass
    except WebSocketDisconnect:
        manager.disconnect(websocket)
    except Exception as e:
        logger.error(f"WebSocket error: {e}")
        manager.disconnect(websocket)
