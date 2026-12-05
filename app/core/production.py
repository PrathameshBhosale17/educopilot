"""Production hardening for the integrated backend (Team 4C, Task 10).

In production (``ENVIRONMENT=production``) the backend serves ONLY the routes Team 4C's
server calls with a verified service token, plus a minimal liveness probe. Every other
path -- the legacy Phase 1/2 workbench (chunk upsert/search/delete, ``/api/v1/chat``,
document/OKF/video/YouTube ingest, legacy sessions, ``/api/v1/foundation``, the static
workbench UI) and the OpenAPI docs -- answers 404 before any handler or body read runs.

This is an allowlist, so it fails closed: a route added later is unreachable in production
until it is listed here. Route handlers still enforce their own service-token checks; the
allowlist only decides which routes exist at all.

Development is unchanged (the workbench stays available) unless
``LEGACY_WORKBENCH_ENABLED=false`` is set. Production ignores that flag: the workbench
cannot be re-enabled in production by configuration.
"""

from __future__ import annotations

import re

from app.core.auth import build_service_jwt_verifier
from app.core.errors import error_response

_SEGMENT = r"[^/]+"

# (method, compiled full-path pattern, requires an Authorization header)
_ALLOWED: tuple[tuple[str, re.Pattern[str], bool], ...] = tuple(
    (method, re.compile(rf"^{pattern}$"), needs_auth_header)
    for method, pattern, needs_auth_header in (
        ("GET", r"/healthz", False),
        # Team 4C ingestion (team4a-ingestion token), app/api/ingest_v1.py
        ("POST", r"/v1/ingest", False),
        ("GET", rf"/v1/ingest/jobs/{_SEGMENT}", False),
        ("DELETE", rf"/v1/documents/{_SEGMENT}", False),
        # Team 4C query and sessions (team4b-query token), app/api/canonical_query.py
        ("POST", r"/api/v1/query", False),
        ("POST", r"/api/v1/query/stream", False),
        ("POST", rf"/api/v1/sessions/{_SEGMENT}/seed", False),
        ("DELETE", rf"/api/v1/sessions/{_SEGMENT}", False),
        # Shared path: with an Authorization header it is Team 4C's verified, workspace-scoped
        # history (app.main -> tenant_history); without one it is the legacy route, so the
        # header-less form is not allowed in production.
        ("GET", rf"/api/v1/sessions/{_SEGMENT}/history", True),
    )
)

_BLOCKED_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
}


class ProductionConfigError(RuntimeError):
    """Production settings are unsafe; the process must not start."""


def is_production(settings) -> bool:
    return str(getattr(settings, "environment", "")).strip().lower() == "production"


def legacy_workbench_enabled(settings) -> bool:
    """The workbench is never available in production; in development it is on unless disabled."""
    if is_production(settings):
        return False
    flag = getattr(settings, "legacy_workbench_enabled", None)
    return True if flag is None else bool(flag)


def route_allowed(method: str, path: str, has_authorization: bool) -> bool:
    method = method.upper()
    for allowed_method, pattern, needs_auth_header in _ALLOWED:
        if method == allowed_method and pattern.match(path):
            return has_authorization or not needs_auth_header
    return False


def blocked_response():
    """The same 404 envelope as any unknown canonical resource; reveals nothing about the route."""
    return error_response(404, "not_found", headers=dict(_BLOCKED_HEADERS))


def validate_production_settings(settings) -> None:
    """Refuse to start an unsafe production backend. Messages name settings, never values."""
    if not is_production(settings):
        return
    problems: list[str] = []
    if settings.storage_mode == "demo":
        problems.append("STORAGE_MODE=demo keeps vectors only in memory; use local or external")
    if build_service_jwt_verifier(settings) is None:
        problems.append("SERVICE_JWT_JWKS_FILE and SERVICE_JWT_ISSUER must name a valid public JWKS and issuer")
    if problems:
        raise ProductionConfigError("unsafe production configuration: " + "; ".join(problems))
