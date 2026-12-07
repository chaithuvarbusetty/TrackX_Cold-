"""
==============================================================================
FILE: backend/core/auth.py
PURPOSE:
Password hashing (PBKDF2-SHA256, 600k iterations) and HMAC-SHA256 signed
HttpOnly session cookie verification for TracX ColdChain CMS.
==============================================================================
"""

import os
import hmac
import time
import json
import base64
import hashlib
import secrets
from typing import Optional, Dict, Any

SESSION_COOKIE_NAME = "tracx_session"
SESSION_TTL_SECONDS = 86400  # 24 hours
PBKDF2_ITERATIONS = 600_000


def hash_password(password: str, salt: Optional[bytes] = None) -> str:
    """Hashes a plaintext password with PBKDF2-HMAC-SHA256 and a random salt."""
    if salt is None:
        salt = secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, PBKDF2_ITERATIONS)
    return f"pbkdf2_sha256${PBKDF2_ITERATIONS}${salt.hex()}${dk.hex()}"


def verify_password(password: str, stored_hash: str) -> bool:
    """Constant-time verification of a password against a stored PBKDF2 hash."""
    try:
        algo, iter_s, salt_hex, hash_hex = stored_hash.split("$", 3)
        if algo != "pbkdf2_sha256":
            return False
        iterations = int(iter_s)
        salt = bytes.fromhex(salt_hex)
        expected = bytes.fromhex(hash_hex)
        dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations)
        return hmac.compare_digest(dk, expected)
    except Exception:
        return False


def _get_auth_secret() -> bytes:
    secret = os.environ.get("AUTH_SECRET", "").strip()
    if not secret:
        # Ephemeral fallback per-process if env not configured (forces re-login on restart)
        secret = _EPHEMERAL_SECRET
    return secret.encode("utf-8")


_EPHEMERAL_SECRET = secrets.token_hex(32)


def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(data: str) -> bytes:
    padding = "=" * (-len(data) % 4)
    return base64.urlsafe_b64decode(data + padding)


def create_session_token(username: str, role: str = "admin") -> str:
    """Creates an HMAC-SHA256 signed session token with expiration."""
    payload = {
        "sub": username,
        "role": role,
        "exp": int(time.time()) + SESSION_TTL_SECONDS,
    }
    body = _b64url_encode(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
    sig = hmac.new(_get_auth_secret(), body.encode("ascii"), hashlib.sha256).digest()
    return f"{body}.{_b64url_encode(sig)}"


def verify_session_token(token: Optional[str]) -> Optional[Dict[str, Any]]:
    """Verifies an HMAC-SHA256 signed session token and checks expiry."""
    if not token or "." not in token:
        return None
    try:
        body, sig_b64 = token.split(".", 1)
        expected_sig = hmac.new(_get_auth_secret(), body.encode("ascii"), hashlib.sha256).digest()
        provided_sig = _b64url_decode(sig_b64)
        if not hmac.compare_digest(expected_sig, provided_sig):
            return None
        payload = json.loads(_b64url_decode(body).decode("utf-8"))
        if int(payload.get("exp", 0)) < int(time.time()):
            return None
        return payload
    except Exception:
        return None


def authenticate_user(username: str, password: str) -> Optional[Dict[str, str]]:
    """Validates login credentials against ADMIN_USERNAME/ADMIN_EMAIL/.env or the users database table."""
    uname = username.strip()
    expected_user = os.environ.get("ADMIN_USERNAME", "admin").strip()
    expected_email = os.environ.get("ADMIN_EMAIL", "").strip().lower()
    stored_hash = os.environ.get("ADMIN_PASSWORD_HASH", "").strip()
    matches_admin = hmac.compare_digest(uname, expected_user) or (
        bool(expected_email) and hmac.compare_digest(uname.lower(), expected_email)
    )
    if stored_hash and matches_admin:
        if verify_password(password, stored_hash):
            return {"username": expected_user, "role": "admin"}
        return None

    from ..database.coldchain_db import coldchain_db
    db_user = coldchain_db.get_user(uname)
    if db_user and verify_password(password, str(db_user["password_hash"])):
        return {"username": str(db_user["username"]), "role": str(db_user.get("role") or "operator")}
    return None


def get_request_user(request: Any) -> Optional[Dict[str, str]]:
    """Extracts the authenticated user {username, role} from a FastAPI Request cookie."""
    token = request.cookies.get(SESSION_COOKIE_NAME)
    payload = verify_session_token(token)
    if not payload:
        return None
    return {
        "username": str(payload.get("sub") or "admin"),
        "role": str(payload.get("role") or "operator"),
    }


def scope_owner(user: Optional[Dict[str, str]]) -> Optional[str]:
    """Returns None for admins (see all devices) or the username for non-admin operators."""
    if not user or user.get("role") == "admin":
        return None
    return user.get("username")
