"""
==============================================================================
FILE: devices.py
PURPOSE:
Fleet Overview and Device Management REST API Routes for ColdChain CMS.
Provides indexed overview KPIs, device registration, and fleet hardware lists.
==============================================================================
"""

import re
import time
from typing import List, Dict, Any, Optional
from fastapi import APIRouter, HTTPException, Request, status
from pydantic import BaseModel, Field, field_validator

from ...core.auth import get_request_user, scope_owner
from ...database.coldchain_db import coldchain_db
from ...services.coldchain_engine import coldchain_engine
from ..websocket import manager

devices_router = APIRouter(tags=["Devices & Fleet"])


def _clean_text(v: str) -> str:
    return re.sub(r"[\x00-\x1f\x7f<>]", "", v).strip()


class DeviceCreatePayload(BaseModel):
    device_id: str = Field(..., min_length=2, max_length=32, pattern=r"^[A-Za-z0-9_-]+$")
    imei: str = Field(..., min_length=8, max_length=24, pattern=r"^[A-Za-z0-9_-]+$")
    vehicle_name: str = Field(..., min_length=1, max_length=80)
    cargo_type: str = Field(..., min_length=1, max_length=80)
    target_min_c: float = Field(2.0, ge=-80.0, le=50.0)
    target_max_c: float = Field(8.0, ge=-80.0, le=60.0)
    sampling_interval_sec: int = Field(20, ge=5, le=3600)
    reefer_class: Optional[str] = Field("HEAVY_TRAILER", max_length=32)
    fuel_mode: Optional[str] = Field(None, max_length=16)
    fuel_rate: Optional[float] = Field(None, ge=0.1, le=100.0)
    tariff_inr: Optional[float] = Field(None, ge=1.0, le=500.0)

    @field_validator("vehicle_name", "cargo_type")
    @classmethod
    def sanitize_text(cls, v: str) -> str:
        cleaned = _clean_text(v)
        if not cleaned:
            raise ValueError("Field cannot be blank")
        return cleaned


class DeviceUpdatePayload(BaseModel):
    vehicle_name: Optional[str] = Field(None, min_length=1, max_length=80)
    cargo_type: Optional[str] = Field(None, min_length=1, max_length=80)
    target_min_c: Optional[float] = Field(None, ge=-80.0, le=50.0)
    target_max_c: Optional[float] = Field(None, ge=-80.0, le=60.0)
    sampling_interval_sec: Optional[int] = Field(None, ge=5, le=3600)
    imei: Optional[str] = Field(None, min_length=8, max_length=24, pattern=r"^[A-Za-z0-9_-]+$")
    reefer_class: Optional[str] = Field(None, max_length=32)
    fuel_mode: Optional[str] = Field(None, max_length=16)
    fuel_rate: Optional[float] = Field(None, ge=0.1, le=100.0)
    tariff_inr: Optional[float] = Field(None, ge=1.0, le=500.0)

    @field_validator("vehicle_name", "cargo_type")
    @classmethod
    def sanitize_opt_text(cls, v: Optional[str]) -> Optional[str]:
        return _clean_text(v) if v is not None else None


@devices_router.get("/api/v1/fleet/overview")
async def get_fleet_overview(request: Request):
    """Returns indexed fleet summary, active vehicles table, and 24h temperature trend."""
    owner = scope_owner(get_request_user(request))
    overview = coldchain_db.get_fleet_overview(owner_username=owner)
    return overview


@devices_router.get("/api/v1/devices")
async def list_devices(request: Request):
    """Lists all registered devices matching frontend expectations."""
    owner = scope_owner(get_request_user(request))
    return {"devices": coldchain_db.get_devices(owner_username=owner)}


@devices_router.post("/api/v1/devices", status_code=status.HTTP_201_CREATED)
async def register_new_device(body: DeviceCreatePayload, request: Request):
    """Registers a new vehicle hardware tracker and updates materialized hot state."""
    if body.target_min_c >= body.target_max_c:
        raise HTTPException(
            status_code=400,
            detail="Target minimum temperature must be strictly less than target maximum temperature"
        )
    user = get_request_user(request)
    owner = scope_owner(user)
    payload = body.model_dump()
    if user:
        payload["owner_username"] = user["username"]

    try:
        created = coldchain_db.register_device(payload)
        coldchain_engine.sync_devices()
        overview = coldchain_db.get_fleet_overview(owner_username=owner)

        await manager.broadcast_fleet_sync()

        return {"device": created, "overview": overview}
    except Exception as e:
        raise HTTPException(status_code=409, detail=str(e))


@devices_router.get("/api/v1/devices/{device_id}")
async def get_device_by_id(device_id: str, request: Request):
    dev = coldchain_db.get_device(device_id)
    if not dev:
        raise HTTPException(status_code=404, detail=f"Device {device_id} not found")
    owner = scope_owner(get_request_user(request))
    if owner and dev.get("owner_username") != owner:
        raise HTTPException(status_code=403, detail="Not authorized for this device")
    return dev


@devices_router.put("/api/v1/devices/{device_id}")
async def update_device_by_id(device_id: str, body: DeviceUpdatePayload, request: Request):
    """Updates vehicle metadata (name, cargo, min/max thresholds, IMEI) and broadcasts state."""
    existing = coldchain_db.get_device(device_id)
    if not existing:
        raise HTTPException(status_code=404, detail=f"Device {device_id} not found")
    owner = scope_owner(get_request_user(request))
    if owner and existing.get("owner_username") != owner:
        raise HTTPException(status_code=403, detail="Not authorized to update this device")

    payload = body.model_dump(exclude_none=True)
    target_min = payload.get("target_min_c")
    target_max = payload.get("target_max_c")
    if target_min is not None and target_max is not None and target_min >= target_max:
        raise HTTPException(
            status_code=400,
            detail="Target minimum temperature must be strictly less than target maximum temperature"
        )

    updated = coldchain_db.update_device(device_id, payload)
    if not updated:
        raise HTTPException(status_code=404, detail=f"Device {device_id} not found")

    coldchain_engine.sync_devices()
    overview = coldchain_db.get_fleet_overview(owner_username=owner)

    await manager.broadcast_fleet_sync()

    return {"device": updated, "overview": overview}


@devices_router.delete("/api/v1/devices/{device_id}")
async def delete_device(device_id: str, request: Request):
    existing = coldchain_db.get_device(device_id)
    if not existing:
        raise HTTPException(status_code=404, detail=f"Device {device_id} not found")
    owner = scope_owner(get_request_user(request))
    if owner and existing.get("owner_username") != owner:
        raise HTTPException(status_code=403, detail="Not authorized to delete this device")

    ok = coldchain_db.delete_device(device_id)
    if not ok:
        raise HTTPException(status_code=404, detail=f"Device {device_id} not found")
    coldchain_engine.sync_devices()
    overview = coldchain_db.get_fleet_overview(owner_username=owner)

    await manager.broadcast_fleet_sync()

    return {"deleted": True, "device_id": device_id, "message": f"Device {device_id} removed", "overview": overview}
