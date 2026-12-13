"""
==============================================================================
FILE: geofences.py
PURPOSE:
Geofence Perimeter Definition and Boundary Management Routes for ColdChain CMS.
==============================================================================
"""

from typing import Dict, Any, Optional
from fastapi import APIRouter, HTTPException, Request, status
from pydantic import BaseModel, Field
from ...core.auth import get_request_user, scope_owner
from ...database.coldchain_db import coldchain_db
from ...services.coldchain_engine import coldchain_engine

geofences_router = APIRouter(tags=["Geofences"])


class GeofenceCreatePayload(BaseModel):
    name: str = Field(..., min_length=1, max_length=100)
    device_id: str = Field("ALL", min_length=1, max_length=32)
    geometry: Dict[str, Any]
    rules: Optional[Dict[str, Any]] = None
    enabled: bool = True


@geofences_router.get("/api/v1/geofences")
async def list_geofences():
    """Lists all configured circular and polygonal geofence perimeters."""
    return {"geofences": coldchain_db.get_geofences()}


@geofences_router.post("/api/v1/geofences", status_code=status.HTTP_201_CREATED)
async def create_geofence(payload: GeofenceCreatePayload, request: Request):
    """Creates a new spatial boundary rule with temperature and dwell thresholds."""
    owner = scope_owner(get_request_user(request))
    data = payload.model_dump()
    if owner is not None:
        owned_ids = {d["device_id"] for d in coldchain_db.get_devices(owner_username=owner)}
        if data["device_id"] == "ALL" or data["device_id"] not in owned_ids:
            raise HTTPException(status_code=403, detail="Not authorized to create geofence for this device")
    data["name"] = data["name"].strip()
    if not data["name"]:
        raise HTTPException(status_code=400, detail="name is required")
    geofence = coldchain_db.create_geofence(data)
    coldchain_engine.refresh_geofences()
    return {"geofence": geofence}


@geofences_router.delete("/api/v1/geofences/{geofence_id}")
async def delete_geofence(geofence_id: int, request: Request):
    """Deletes an active geofence perimeter (scoped to device owner or admin)."""
    owner = scope_owner(get_request_user(request))
    if owner is not None:
        owned_ids = {d["device_id"] for d in coldchain_db.get_devices(owner_username=owner)}
        all_gfs = coldchain_db.get_geofences()
        target = next((g for g in all_gfs if int(g.get("id", -1)) == geofence_id), None)
        if not target:
            raise HTTPException(status_code=404, detail="Geofence not found")
        if target.get("device_id") not in owned_ids:
            raise HTTPException(status_code=403, detail="Not authorized to delete this geofence")
    deleted = coldchain_db.delete_geofence(geofence_id)
    coldchain_engine.refresh_geofences()
    return {"deleted": deleted}
