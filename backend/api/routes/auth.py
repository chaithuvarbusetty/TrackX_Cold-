"""
==============================================================================
FILE: backend/api/routes/auth.py
PURPOSE:
Authentication routes (login, logout, session check) with HttpOnly cookies.
==============================================================================
"""

from fastapi import APIRouter, HTTPException, Request, Response, status
from pydantic import BaseModel, Field

from ...core.auth import (
    SESSION_COOKIE_NAME,
    SESSION_TTL_SECONDS,
    authenticate_user,
    create_session_token,
    verify_session_token,
)

auth_router = APIRouter(tags=["Authentication"])


class LoginPayload(BaseModel):
    username: str = Field(..., min_length=1, max_length=64)
    password: str = Field(..., min_length=1, max_length=128)


@auth_router.post("/api/v1/auth/login")
async def login(payload: LoginPayload, request: Request, response: Response):
    """Authenticates admin user and sets an HttpOnly signed session cookie."""
    user = authenticate_user(payload.username, payload.password)
    if not user:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid username or password",
        )

    token = create_session_token(user["username"], user["role"])
    is_https = (
        request.url.scheme == "https"
        or request.headers.get("x-forwarded-proto", "").lower() == "https"
    )
    response.set_cookie(
        key=SESSION_COOKIE_NAME,
        value=token,
        max_age=SESSION_TTL_SECONDS,
        httponly=True,
        samesite="lax",
        secure=is_https,
        path="/",
    )
    return {"authenticated": True, "username": user["username"], "role": user["role"]}


@auth_router.post("/api/v1/auth/logout")
async def logout(response: Response):
    """Clears the active session cookie."""
    response.delete_cookie(key=SESSION_COOKIE_NAME, path="/")
    return {"authenticated": False}


@auth_router.get("/api/v1/auth/me")
async def get_current_user(request: Request):
    """Returns current authenticated user or 401 if not logged in."""
    token = request.cookies.get(SESSION_COOKIE_NAME)
    payload = verify_session_token(token)
    if not payload:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication required",
        )
    return {
        "authenticated": True,
        "username": payload.get("sub", "admin"),
        "role": payload.get("role", "admin"),
    }
