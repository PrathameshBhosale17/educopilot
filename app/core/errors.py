"""Safe error envelope for the Team 4C-facing (canonical) API.

Every error returned on a canonical path has exactly this shape::

    {"error": {"code": "<fixed code>", "message": "<fixed, generic text>"}}

Messages come only from the fixed table below -- never from exception text,
upstream responses, file paths, tokens or stack traces. Legacy (workbench)
routes keep their existing ``{"detail": ...}`` responses unchanged.
"""

from __future__ import annotations

import logging
from typing import Literal

from fastapi.responses import JSONResponse

logger = logging.getLogger("app.errors")

ErrorCode = Literal[
    "unauthorized",
    "forbidden",
    "not_found",
    "method_not_allowed",
    "conflict",
    "payload_too_large",
    "unsupported_type",
    "invalid_request",
    "busy",
    "llm_unavailable",
    "upstream_unavailable",
    "auth_unavailable",
    "internal",
]

SAFE_MESSAGES: dict[str, str] = {
    "unauthorized": "Missing or invalid service credentials.",
    "forbidden": "These service credentials are not allowed to use this operation.",
    "not_found": "The requested resource was not found.",
    "method_not_allowed": "This method is not allowed for this resource.",
    "conflict": "The request conflicts with the current state of the resource.",
    "payload_too_large": "The request or file is too large.",
    "unsupported_type": "The file type is not supported.",
    "invalid_request": "The request is invalid.",
    "busy": "The service is busy. Try again later.",
    "llm_unavailable": "The answer model is unavailable. Try again later.",
    "upstream_unavailable": "A required backend service is unavailable. Try again later.",
    "auth_unavailable": "Service authentication is not configured.",
    "internal": "An internal error occurred.",
}

# Paths served to Team 4C (ingest/jobs in P9, query/stream in P8). Only these get
# the envelope. 4C's session routes live under /api/v1/sessions/{id}/..., which the
# legacy workbench also uses; they are added here when P8 replaces those routes.
CANONICAL_PREFIXES: tuple[str, ...] = ("/v1/", "/api/v1/query")

_STATUS_CODES: dict[int, str] = {
    400: "invalid_request",
    401: "unauthorized",
    403: "forbidden",
    404: "not_found",
    405: "method_not_allowed",
    409: "conflict",
    413: "payload_too_large",
    415: "unsupported_type",
    422: "invalid_request",
    429: "busy",
    502: "upstream_unavailable",
    503: "upstream_unavailable",
}


def is_canonical_path(path: str) -> bool:
    return path.startswith(CANONICAL_PREFIXES)


def code_for_status(status: int) -> str:
    if status in _STATUS_CODES:
        return _STATUS_CODES[status]
    return "internal" if status >= 500 else "invalid_request"


class ApiError(Exception):
    """An expected, client-visible failure on a canonical route.

    ``reason`` is for server logs only and is never sent to the client.
    """

    def __init__(self, status: int, code: str, *, reason: str = "", headers: dict[str, str] | None = None):
        if code not in SAFE_MESSAGES:
            raise ValueError(f"unknown error code {code!r}")
        super().__init__(code)
        self.status = status
        self.code = code
        self.reason = reason
        self.headers = headers or {}


def error_response(status: int, code: str, *, headers: dict[str, str] | None = None,
                   fields: list[str] | None = None) -> JSONResponse:
    if code not in SAFE_MESSAGES:
        code = "internal"
    body: dict = {"code": code, "message": SAFE_MESSAGES[code]}
    if fields:
        body["fields"] = fields
    return JSONResponse({"error": body}, status_code=status, headers=headers)
