"""Verification of Team 4C's internal service JWTs (ES256).

Team 4C (``lib/serviceJwt.ts``) holds the only private signing key and mints a
short-lived token per server-to-server call. This module holds only PUBLIC keys
(a JWKS file) and checks every token strictly:

- header: ``alg`` must be ES256, ``kid`` must name a configured key, no
  key-carrying or critical headers (``jwk``, ``jku``, ``x5u``, ``x5c``, ``crit``);
- signature, ``iss`` (exact), ``aud`` (exact single string), ``exp``, ``iat``
  (not in the future), lifetime ``exp - iat`` no longer than the configured
  maximum (Team 4C's default is 300 s);
- ``scope`` must be the one scope that belongs to the audience;
- ``workspace_id``, ``sub`` and ``jti`` must be present and well formed;
- ``jti`` may be used once (in-process replay cache; the app runs one worker).

It fails closed: when the key file or issuer is missing or invalid, no verifier
exists and every protected request gets 503 ``auth_unavailable``. The workspace
used by any route comes only from a verified token, never from a request body.
"""

from __future__ import annotations

import json
import logging
import re
import threading
import time
from dataclasses import dataclass
from pathlib import Path

import jwt
from cryptography.hazmat.primitives.asymmetric import ec
from fastapi import Request

from app.core.errors import ApiError

logger = logging.getLogger("app.auth")

ALGORITHM = "ES256"
AUDIENCE_SCOPES: dict[str, str] = {"team4a-ingestion": "ingest", "team4b-query": "query"}
REQUIRED_CLAIMS = ["exp", "iat", "iss", "aud", "sub", "jti"]
FORBIDDEN_HEADERS = ("jwk", "jku", "x5u", "x5c", "crit")

WORKSPACE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
TOKEN_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
KID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
MAX_TOKEN_CHARS = 4096
MAX_JWKS_BYTES = 64 * 1024
MAX_JWKS_KEYS = 20
_BEARER = {"WWW-Authenticate": "Bearer"}


class ServiceAuthConfigError(Exception):
    """The verification key configuration is missing or unusable."""


@dataclass(frozen=True)
class ServicePrincipal:
    """The verified caller. ``workspace_id`` is the only trusted workspace."""

    subject: str
    workspace_id: str
    scope: str
    audience: str
    token_id: str
    expires_at: int


def load_jwks(path: str | Path) -> dict[str, ec.EllipticCurvePublicKey]:
    """Load a JWKS file containing only EC P-256 public signing keys."""
    file = Path(path)
    try:
        raw = file.read_bytes()
    except OSError as exc:
        raise ServiceAuthConfigError("JWKS file cannot be read") from exc
    if len(raw) > MAX_JWKS_BYTES:
        raise ServiceAuthConfigError("JWKS file is too large")
    try:
        document = json.loads(raw.decode("utf-8-sig"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ServiceAuthConfigError("JWKS file is not valid JSON") from exc
    keys = document.get("keys") if isinstance(document, dict) else None
    if not isinstance(keys, list) or not keys or len(keys) > MAX_JWKS_KEYS:
        raise ServiceAuthConfigError("JWKS must contain between 1 and 20 keys")
    result: dict[str, ec.EllipticCurvePublicKey] = {}
    for entry in keys:
        if not isinstance(entry, dict):
            raise ServiceAuthConfigError("JWKS key entries must be objects")
        if "d" in entry or any(name in entry for name in ("p", "q", "dp", "dq", "qi", "k")):
            raise ServiceAuthConfigError("JWKS contains private key material; only public keys are allowed")
        kid = entry.get("kid")
        if not isinstance(kid, str) or not KID_RE.match(kid):
            raise ServiceAuthConfigError("every JWKS key needs a valid kid")
        if kid in result:
            raise ServiceAuthConfigError("duplicate kid in JWKS")
        if entry.get("kty") != "EC" or entry.get("crv") != "P-256":
            raise ServiceAuthConfigError("only EC P-256 keys are allowed")
        if entry.get("alg", ALGORITHM) != ALGORITHM or entry.get("use", "sig") != "sig":
            raise ServiceAuthConfigError("JWKS keys must be ES256 signing keys")
        try:
            key = jwt.PyJWK(entry, algorithm=ALGORITHM).key
        except Exception as exc:  # noqa: BLE001 - any parse failure means an unusable key
            raise ServiceAuthConfigError("JWKS key could not be parsed") from exc
        if not isinstance(key, ec.EllipticCurvePublicKey) or not isinstance(key.curve, ec.SECP256R1):
            raise ServiceAuthConfigError("JWKS key is not an EC P-256 public key")
        result[kid] = key
    return result


class ReplayCache:
    """Remembers token ids until they expire; refuses a second use."""

    def __init__(self, capacity: int):
        self._capacity = capacity
        self._seen: dict[str, int] = {}
        self._lock = threading.Lock()

    def use_once(self, token_id: str, expires_at: int, now: float) -> bool:
        with self._lock:
            if len(self._seen) >= self._capacity:
                self._seen = {k: v for k, v in self._seen.items() if v >= now}
                if len(self._seen) >= self._capacity:
                    # Fail closed rather than forgetting ids that are still valid.
                    raise ApiError(503, "busy", reason="replay cache full")
            previous = self._seen.get(token_id)
            if previous is not None and previous >= now:
                return False
            self._seen[token_id] = expires_at
            return True


class ServiceJwtVerifier:
    def __init__(self, keys: dict[str, ec.EllipticCurvePublicKey], issuer: str, *,
                 leeway_seconds: int = 30, max_ttl_seconds: int = 300, replay_capacity: int = 100_000,
                 clock=time.time):
        if not keys:
            raise ServiceAuthConfigError("no verification keys")
        if not issuer or not issuer.strip():
            raise ServiceAuthConfigError("issuer is required")
        self._keys = dict(keys)
        self._issuer = issuer
        self._leeway = leeway_seconds
        self._max_ttl = max_ttl_seconds
        self._replay = ReplayCache(replay_capacity)
        self._clock = clock

    @property
    def key_ids(self) -> list[str]:
        return sorted(self._keys)

    def verify(self, token: str, audience: str) -> ServicePrincipal:
        if audience not in AUDIENCE_SCOPES:
            raise ValueError(f"unknown audience {audience!r}")
        expected_scope = AUDIENCE_SCOPES[audience]

        def reject(reason: str, status: int = 401) -> ApiError:
            logger.warning("service token rejected: %s (audience=%s)", reason, audience)
            code = "unauthorized" if status == 401 else "forbidden"
            return ApiError(status, code, reason=reason, headers=_BEARER if status == 401 else None)

        if not isinstance(token, str) or not token or len(token) > MAX_TOKEN_CHARS or token.count(".") != 2:
            raise reject("malformed token")
        try:
            header = jwt.get_unverified_header(token)
        except jwt.InvalidTokenError:
            raise reject("unreadable header") from None
        if header.get("alg") != ALGORITHM:
            raise reject("algorithm not allowed")
        if any(name in header for name in FORBIDDEN_HEADERS):
            raise reject("forbidden header parameter")
        if header.get("typ") not in (None, "JWT"):
            raise reject("unexpected typ")
        kid = header.get("kid")
        if not isinstance(kid, str) or kid not in self._keys:
            raise reject("unknown or missing kid")

        now = self._clock()
        try:
            claims = jwt.decode(
                token,
                self._keys[kid],
                algorithms=[ALGORITHM],
                audience=audience,
                issuer=self._issuer,
                leeway=self._leeway,
                options={"require": REQUIRED_CLAIMS, "verify_signature": True, "verify_exp": True,
                         "verify_iat": True, "verify_nbf": True, "verify_aud": True, "verify_iss": True,
                         "strict_aud": True},
            )
        except jwt.InvalidAudienceError:
            raise reject("wrong audience", 403) from None
        except jwt.InvalidTokenError as exc:
            raise reject(f"invalid token ({type(exc).__name__})") from None

        # Defence in depth: re-check the claims PyJWT has already checked.
        if claims.get("aud") != audience:
            raise reject("audience is not exactly the expected string", 403)
        if claims.get("iss") != self._issuer:
            raise reject("wrong issuer")
        exp, iat = claims.get("exp"), claims.get("iat")
        if not isinstance(exp, int) or not isinstance(iat, int) or isinstance(exp, bool) or isinstance(iat, bool):
            raise reject("exp/iat must be integers")
        if exp <= iat:
            raise reject("exp is not after iat")
        if exp - iat > self._max_ttl:
            raise reject("token lifetime exceeds the allowed maximum")
        if iat > now + self._leeway:
            raise reject("iat is in the future")
        if exp < now - self._leeway:
            raise reject("expired")

        scope = claims.get("scope")
        if not isinstance(scope, str):
            raise reject("missing scope")
        if scope != expected_scope:
            raise reject("scope does not match the audience", 403)
        workspace_id = claims.get("workspace_id")
        if not isinstance(workspace_id, str) or not WORKSPACE_ID_RE.match(workspace_id):
            raise reject("missing or malformed workspace_id")
        subject = claims.get("sub")
        if not isinstance(subject, str) or not subject.strip() or len(subject) > 256:
            raise reject("missing or malformed sub")
        token_id = claims.get("jti")
        if not isinstance(token_id, str) or not TOKEN_ID_RE.match(token_id):
            raise reject("missing or malformed jti")
        if not self._replay.use_once(token_id, exp + self._leeway, now):
            raise reject("token already used")

        return ServicePrincipal(subject=subject, workspace_id=workspace_id, scope=scope,
                                audience=audience, token_id=token_id, expires_at=exp)


def build_service_jwt_verifier(settings) -> ServiceJwtVerifier | None:
    """Return a verifier, or ``None`` (fail closed) when keys are missing or invalid."""
    if not settings.service_jwt_jwks_file or not settings.service_jwt_issuer:
        logger.warning("service JWT verification is not configured; canonical routes will return 503")
        return None
    try:
        keys = load_jwks(settings.service_jwt_jwks_file)
        return ServiceJwtVerifier(keys, settings.service_jwt_issuer,
                                  leeway_seconds=settings.service_jwt_leeway_seconds,
                                  max_ttl_seconds=settings.service_jwt_max_ttl_seconds,
                                  replay_capacity=settings.service_jwt_replay_cache_size)
    except ServiceAuthConfigError as exc:
        logger.error("service JWT verification disabled: %s; canonical routes will return 503", exc)
        return None


def require_service_principal(audience: str):
    """FastAPI dependency factory: verify the Bearer token for ``audience``."""
    if audience not in AUDIENCE_SCOPES:
        raise ValueError(f"unknown audience {audience!r}")

    def dependency(request: Request) -> ServicePrincipal:
        verifier = getattr(request.app.state, "service_jwt", None)
        if verifier is None:
            raise ApiError(503, "auth_unavailable", reason="no verifier configured")
        header = request.headers.get("authorization", "")
        scheme, _, token = header.partition(" ")
        token = token.strip()
        if scheme.lower() != "bearer" or not token or " " in token:
            raise ApiError(401, "unauthorized", reason="missing bearer token", headers=_BEARER)
        principal = verifier.verify(token, audience)
        request.state.service_principal = principal
        return principal

    return dependency
