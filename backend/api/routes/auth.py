"""
==============================================================================
FILE: backend/api/routes/auth.py
PURPOSE:
Authentication routes (login, logout, session check) with HttpOnly cookies.
==============================================================================
"""

import os
import re
from fastapi import APIRouter, HTTPException, Request, Response, status
from pydantic import BaseModel, Field, field_validator

from ...core.auth import (
    SESSION_COOKIE_NAME,
    SESSION_TTL_SECONDS,
    authenticate_user,
    create_session_token,
    get_request_user,
    hash_password,
    verify_session_token,
)
from ...database.coldchain_db import coldchain_db

auth_router = APIRouter(tags=["Authentication"])


class LoginPayload(BaseModel):
    username: str = Field(..., min_length=1, max_length=120)
    password: str = Field(..., min_length=1, max_length=128)


class RegisterPayload(BaseModel):
    username: str = Field(..., min_length=3, max_length=32, pattern=r"^[A-Za-z0-9_.-]+$")
    email: str = Field(..., min_length=5, max_length=120)
    password: str = Field(..., min_length=8, max_length=128)
    invite_code: str | None = Field(None, max_length=64)

    @field_validator("email")
    @classmethod
    def validate_email(cls, v: str) -> str:
        cleaned = v.strip().lower()
        if not re.match(r"^[^@\s]+@[^@\s]+\.[^@\s]+$", cleaned):
            raise ValueError("Enter a valid email address")
        return cleaned

    @field_validator("password")
    @classmethod
    def validate_password_strength(cls, v: str) -> str:
        if not re.search(r"[A-Z]", v):
            raise ValueError("Password must contain at least one uppercase letter")
        if not re.search(r"[a-z]", v):
            raise ValueError("Password must contain at least one lowercase letter")
        if not re.search(r"[0-9]", v):
            raise ValueError("Password must contain at least one number")
        return v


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
    admin_user = os.environ.get("ADMIN_USERNAME", "admin").strip()
    if user["username"] == admin_user:
        email = os.environ.get("ADMIN_EMAIL", "").strip()
    else:
        db_u = coldchain_db.get_user(user["username"])
        email = str(db_u.get("email") or "") if db_u else ""
    return {
        "authenticated": True,
        "username": user["username"],
        "email": email,
        "role": user["role"],
    }


@auth_router.post("/api/v1/auth/register", status_code=status.HTTP_201_CREATED)
async def register(payload: RegisterPayload, request: Request, response: Response):
    """Registers a new operator account (requires admin session, valid invite code, or ALLOW_PUBLIC_SIGNUP=true)."""
    allow_public = os.environ.get("ALLOW_PUBLIC_SIGNUP", "false").strip().lower() == "true"
    expected_invite = os.environ.get("SIGNUP_INVITE_CODE", "").strip()
    req_user = get_request_user(request)
    is_admin = bool(req_user and req_user.get("role") == "admin")
    has_invite = bool(expected_invite and payload.invite_code and hmac.compare_digest(payload.invite_code.strip(), expected_invite))
    if not (allow_public or is_admin or has_invite):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Registration is invite-only. Contact an administrator.",
        )

    uname = payload.username.strip()
    mail = payload.email.strip().lower()
    admin_user = os.environ.get("ADMIN_USERNAME", "admin").strip()
    admin_email = os.environ.get("ADMIN_EMAIL", "").strip().lower()
    if uname.lower() == admin_user.lower() or coldchain_db.get_user(uname):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Username is already registered",
        )
    if (admin_email and mail == admin_email) or coldchain_db.get_user_by_email(mail):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Email is already registered",
        )

    pw_hash = hash_password(payload.password)
    try:
        created = coldchain_db.create_user(uname, mail, pw_hash, role="operator")
    except Exception:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Unable to create account. Please try again.",
        )
    token = create_session_token(created["username"], created["role"])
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
    return {"authenticated": True, "username": created["username"], "email": created["email"], "role": created["role"]}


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
    uname = str(payload.get("sub", "admin"))
    admin_user = os.environ.get("ADMIN_USERNAME", "admin").strip()
    if uname == admin_user:
        email = os.environ.get("ADMIN_EMAIL", "").strip()
    else:
        db_u = coldchain_db.get_user(uname)
        email = str(db_u.get("email") or "") if db_u else ""
    return {
        "authenticated": True,
        "username": uname,
        "email": email,
        "role": payload.get("role", "admin"),
    }
