"""
==============================================================================
FILE: main.py
PURPOSE:
Unified FastAPI Application Server for ColdChain CMS & TracX Fleet Telemetry.
Combines real-time WebSocket streaming, indexed SQLite query performance,
dual-layer AI predictions, hardware ingestion, and React SPA static serving.
==============================================================================
"""

import os
import sys
import time
import asyncio
import logging
from collections import defaultdict, deque
from dotenv import load_dotenv

load_dotenv()

# Silence benign Windows IOCP connection reset traceback (WinError 10054)
if sys.platform == "win32":
    try:
        from asyncio.proactor_events import _ProactorBasePipeTransport
        _orig_call_conn_lost = _ProactorBasePipeTransport._call_connection_lost
        def _silent_conn_lost(self, exc):
            try:
                _orig_call_conn_lost(self, exc)
            except (ConnectionResetError, ConnectionAbortedError, OSError):
                pass
        _ProactorBasePipeTransport._call_connection_lost = _silent_conn_lost
    except Exception:
        pass
from contextlib import asynccontextmanager
from fastapi import FastAPI, Request, HTTPException
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse, JSONResponse
from fastapi.middleware.cors import CORSMiddleware

from .core.auth import SESSION_COOKIE_NAME, verify_session_token
from .database.coldchain_db import coldchain_db
from .services.coldchain_engine import coldchain_engine
from .api.websocket import websocket_router, manager
from .api.routes.auth import auth_router
from .api.routes.telemetry import telemetry_router
from .api.routes.devices import devices_router
from .api.routes.trips import trips_router
from .api.routes.alerts import alerts_router
from .api.routes.ai import ai_router
from .api.routes.geofences import geofences_router
from .api.routes.notifications import notifications_router

logger = logging.getLogger("coldchain.main")


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Application startup and shutdown hooks."""
    # 1. Initialize DB tables and indexes
    coldchain_db.init_schema()
    # 2. Sync devices into simulation engine
    coldchain_engine.sync_devices()
    # 3. Start 1Hz background simulation loop
    sim_task = asyncio.create_task(coldchain_engine.run_loop())
    yield
    # Shutdown cleanup
    coldchain_engine.is_running = False
    sim_task.cancel()
    try:
        await sim_task
    except asyncio.CancelledError:
        pass


app = FastAPI(
    title="ColdChain CMS & Fleet Telemetry Platform",
    description="Real-time Cold-Chain Command Center",
    version="2.5.0",
    lifespan=lifespan,
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
)

# Strict Cross-Origin Resource Sharing (CORS)
_allowed_origins = [
    "http://127.0.0.1:8000",
    "http://localhost:8000",
    "https://tipper-compost-fantasize.ngrok-free.dev",
]
_ngrok_domain = os.environ.get("NGROK_DOMAIN", "").strip()
if _ngrok_domain:
    _origin = f"https://{_ngrok_domain}" if not _ngrok_domain.startswith("http") else _ngrok_domain
    if _origin not in _allowed_origins:
        _allowed_origins.append(_origin)

app.add_middleware(
    CORSMiddleware,
    allow_origins=_allowed_origins,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allow_headers=["Content-Type", "Authorization", "ngrok-skip-browser-warning"],
)

# Sliding-window IP rate limiter
_RATE_BUCKETS: dict[str, deque[float]] = defaultdict(deque)
_PUBLIC_HARDWARE_PATHS = {
    "/api/v1/telemetry",
    "/api/v1/telemetry/temperature",
    "/api/v1/telemetry/gps",
    "/api/v1/telemetry/tamper",
    "/api/container/data",
    "/data",
}
_PUBLIC_AUTH_PATHS = {
    "/api/v1/health",
    "/api/v1/auth/login",
    "/api/v1/auth/register",
    "/api/v1/auth/logout",
    "/api/v1/auth/me",
}
_PROTECTED_NON_API_PATHS = {"/logs", "/temperature", "/trips", "/summary"}


def _check_rate_limit(bucket_key: str, limit: int, window_sec: float = 60.0) -> bool:
    now = time.monotonic()
    q = _RATE_BUCKETS[bucket_key]
    while q and (now - q[0]) > window_sec:
        q.popleft()
    if len(q) >= limit:
        return False
    q.append(now)
    return True


@app.middleware("http")
async def security_and_auth_middleware(request: Request, call_next):
    """Enforces body limits, IP rate limits, session auth, security headers, and no-cache."""
    path = request.url.path
    method = request.method.upper()
    client_ip = (
        request.headers.get("x-forwarded-for", "").split(",")[0].strip()
        or (request.client.host if request.client else "unknown")
    )

    # 1. Reject oversized request bodies (> 1 MB)
    content_len = request.headers.get("content-length")
    if content_len and content_len.isdigit() and int(content_len) > 1_048_576:
        return JSONResponse(status_code=413, content={"detail": "Payload too large"})

    # 2. IP Rate Limiting
    if path == "/api/v1/auth/login" and method == "POST":
        if not _check_rate_limit(f"login:{client_ip}", limit=10, window_sec=60.0):
            return JSONResponse(status_code=429, content={"detail": "Too many login attempts. Try again in 1 minute."})
    elif path == "/api/v1/auth/register" and method == "POST":
        if not _check_rate_limit(f"register:{client_ip}", limit=5, window_sec=60.0):
            return JSONResponse(status_code=429, content={"detail": "Too many registration attempts. Try again in 1 minute."})
    elif path == "/api/v1/db/benchmark" and method == "POST":
        if not _check_rate_limit(f"bench:{client_ip}", limit=5, window_sec=60.0):
            return JSONResponse(status_code=429, content={"detail": "Benchmark rate limit exceeded."})
    elif path in _PUBLIC_HARDWARE_PATHS and method == "POST":
        if not _check_rate_limit(f"hw:{client_ip}", limit=180, window_sec=60.0):
            return JSONResponse(status_code=429, content={"detail": "Hardware ingestion rate limit exceeded."})
    elif path.startswith("/api/") and method in {"POST", "PUT", "DELETE"}:
        if not _check_rate_limit(f"write:{client_ip}", limit=60, window_sec=60.0):
            return JSONResponse(status_code=429, content={"detail": "Too many write requests."})

    # 3. Authentication Gate (login required for all APIs/logs except health, auth, & hardware ingestion)
    is_hardware_post = method == "POST" and path in _PUBLIC_HARDWARE_PATHS
    is_protected_path = (
        (path.startswith("/api/") and path not in _PUBLIC_AUTH_PATHS and not is_hardware_post)
        or path in _PROTECTED_NON_API_PATHS
    )
    if method != "OPTIONS" and is_protected_path:
        token = request.cookies.get(SESSION_COOKIE_NAME)
        if not verify_session_token(token):
            return JSONResponse(status_code=401, content={"detail": "Authentication required"})

    response = await call_next(request)

    # 4. Security Headers
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
    response.headers["Permissions-Policy"] = "geolocation=(), microphone=(), camera=()"
    if request.url.scheme == "https" or request.headers.get("x-forwarded-proto", "").lower() == "https":
        response.headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains"

    if path.endswith((".js", ".css", ".html")) or path == "/" or "/api/" in path:
        response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
        response.headers["Pragma"] = "no-cache"
        response.headers["Expires"] = "0"
    return response


# ============================================================================
# REGISTER MODULAR ROUTERS
# ============================================================================
app.include_router(auth_router)
app.include_router(telemetry_router)
app.include_router(devices_router)
app.include_router(trips_router)
app.include_router(geofences_router)
app.include_router(alerts_router)
app.include_router(notifications_router)
app.include_router(ai_router)
app.include_router(websocket_router)


# ============================================================================
# RUNTIME CLIENT CONFIG
# ============================================================================
@app.get("/api/v1/config")
async def get_client_config():
    """Exposes optional client-side keys (e.g. Google Maps) from environment."""
    return {
        "googleMapsApiKey": os.environ.get("GOOGLE_MAPS_API_KEY") or os.environ.get("VITE_GOOGLE_MAPS_API_KEY") or ""
    }


# ============================================================================
# MOUNT STATIC REACT FRONTEND SPA
# ============================================================================
base_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
frontend_dist = os.path.join(base_dir, "frontend_2.0", "dist")

if os.path.exists(frontend_dist) and os.path.exists(os.path.join(frontend_dist, "index.html")):
    # Mount dist directory for CSS/JS assets
    app.mount("/assets", StaticFiles(directory=os.path.join(frontend_dist, "assets")), name="assets")

    @app.get("/{full_path:path}")
    async def serve_spa(full_path: str):
        # Don't intercept API or WebSocket paths
        if full_path.startswith("api/") or full_path.startswith("ws/"):
            raise HTTPException(status_code=404, detail="Not found")
        candidate = os.path.join(frontend_dist, full_path)
        if os.path.exists(candidate) and os.path.isfile(candidate):
            return FileResponse(candidate)
        return FileResponse(os.path.join(frontend_dist, "index.html"))
