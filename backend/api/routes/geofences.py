"""
==============================================================================
FILE: geofences.py
PURPOSE:
Geofence Perimeter Definition and Boundary Management Routes for ColdChain CMS.
==============================================================================
"""

from typing import Dict, Any, Optional
from fastapi import APIRouter, HTTPException, status
from pydantic import BaseModel, Field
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
async def create_geofence(payload: GeofenceCreatePayload):
    """Creates a new spatial boundary rule with temperature and dwell thresholds."""
    data = payload.model_dump()
    data["name"] = data["name"].strip()
    if not data["name"]:
        raise HTTPException(status_code=400, detail="name is required")
    geofence = coldchain_db.create_geofence(data)
    coldchain_engine.refresh_geofences()
    return {"geofence": geofence}


@geofences_router.delete("/api/v1/geofences/{geofence_id}")
async def delete_geofence(geofence_id: int):
    """Deletes an active geofence perimeter."""
    deleted = coldchain_db.delete_geofence(geofence_id)
    coldchain_engine.refresh_geofences()
    return {"deleted": deleted}
