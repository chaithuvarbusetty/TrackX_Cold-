"""
==============================================================================
FILE: alerts.py
PURPOSE:
Safety Excursion, Tamper, and Real-Time Alarm Audit Routes for ColdChain CMS.
==============================================================================
"""

import time
from typing import Optional, Literal
from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel
from ...core.auth import get_request_user, scope_owner
from ...database.coldchain_db import coldchain_db
from ..websocket import manager

alerts_router = APIRouter(tags=["Alerts"])


class AlertStatusPayload(BaseModel):
    status: Literal["Active", "Acknowledged", "Resolved"]


@alerts_router.get("/api/v1/alerts")
async def list_alerts(
    request: Request,
    device_id: Optional[str] = Query(None),
    alert_type: Optional[str] = Query(None),
    status: Optional[str] = Query(None)
):
    """Retrieves real-time alerts audit feed with optional device, status, or severity filters."""
    owner = scope_owner(get_request_user(request))
    alerts = coldchain_db.get_alerts(device_id=device_id, alert_type=alert_type, status=status)
    if owner is not None:
        owned_ids = {d["device_id"] for d in coldchain_db.get_devices(owner_username=owner)}
        alerts = [a for a in alerts if a.get("device_id") in owned_ids]
    return {"alerts": alerts}


@alerts_router.post("/api/v1/alerts/{alert_id}/status")
async def update_alert_status(alert_id: str, payload: AlertStatusPayload):
    """Updates the acknowledgement or resolution state of an active safety alarm."""
    new_status = payload.status

    updated = coldchain_db.update_alert_status(alert_id, new_status)
    if not updated:
        raise HTTPException(status_code=404, detail="Alert not found")

    await manager.broadcast({
        "type": "ALERT_UPDATED",
        "server_ts_ms": int(time.time() * 1000),
        "alert": updated
    })

    return {"alert": updated}
