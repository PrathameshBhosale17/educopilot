"""Task 10: production route allowlist, startup validation and health endpoint.

Keys are generated per test run; nothing real is used.
"""
import json
import time
import uuid

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import ec
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.core.production import ProductionConfigError, legacy_workbench_enabled, route_allowed
from app.main import create_app

ISSUER = "https://educopilot.internal"
KID = "t10-kid"
SID = str(uuid.uuid4())

# Every legacy/workbench route (method, path, json body) -- all must be unreachable in production.
LEGACY_ROUTES = [
    ("GET", "/", None),
    ("GET", "/static/app.js", None),
    ("GET", "/docs", None),
    ("GET", "/redoc", None),
    ("GET", "/openapi.json", None),
    ("GET", "/api/v1/foundation", None),
    ("GET", "/api/v1/chat/status", None),
    ("POST", "/api/v1/chat", {"query": "hello"}),
    ("POST", "/api/v1/collections/documents/chunks",
     {"chunks": [{"chunk_id": "c", "document_id": "d", "text": "t", "vector": [0.1, 0.2, 0.3, 0.4]}]}),
    ("POST", "/api/v1/collections/documents/search", {"vector": [0.1, 0.2, 0.3, 0.4]}),
    ("DELETE", "/api/v1/collections/documents/documents/d", None),
    ("DELETE", "/api/v1/collections/documents/chunks/c", None),
    ("POST", "/api/v1/sessions", None),
    ("GET", f"/api/v1/sessions/{SID}/history", None),  # header-less = legacy form
    ("POST", f"/api/v1/sessions/{SID}/turns", {"query": "q", "answer": "a"}),
    ("POST", f"/api/v1/sessions/{SID}/resolve", {"query": "q"}),
    ("POST", "/api/v1/config/validate", {}),
    ("POST", "/api/v1/documents/similarity", {}),
    ("POST", "/api/v1/documents/ingest", {}),
    ("GET", "/api/v1/documents/storage", None),
    ("POST", "/api/v1/okf/ingest", {}),
    ("GET", "/api/v1/okf/bundles", None),
    ("GET", "/api/v1/okf/bundles/b/export", None),
    ("POST", "/api/v1/videos/ingest", None),
    ("GET", "/api/v1/videos/d/transcript", None),
    ("POST", "/api/v1/youtube/ingest", {}),
    ("GET", "/api/v1/youtube/d/transcript", None),
    # Method confusion on allowlisted paths
    ("GET", "/v1/ingest", None),
    ("PUT", "/api/v1/query", {}),
    ("GET", "/api/v1/query/stream", None),
    # Path tricks
    ("GET", "/healthz/", None),
    ("POST", "/v1/ingest/", {}),
    ("POST", "/v1/ingest/../../api/v1/chat", {"query": "x"}),
]


@pytest.fixture(scope="module")
def key():
    return ec.generate_private_key(ec.SECP256R1())


@pytest.fixture
def jwks(tmp_path, key):
    jwk = json.loads(jwt.algorithms.ECAlgorithm.to_jwk(key.public_key()))
    jwk.update(kid=KID, use="sig", alg="ES256")
    path = tmp_path / "jwks.json"
    path.write_text(json.dumps({"keys": [jwk]}), encoding="utf-8")
    return path


def settings(**overrides):
    base = dict(_env_file=None, storage_mode="local", qdrant_local_path=None, vector_size=4, ollama_enabled=False)
    base.update(overrides)
    return Settings(**base)


def prod_settings(jwks_path, **overrides):
    return settings(environment="production", service_jwt_jwks_file=str(jwks_path),
                    service_jwt_issuer=ISSUER, **overrides)


def token(key, aud="team4b-query", scope="query"):
    now = int(time.time())
    payload = {"sub": "u1", "workspace_id": "ws1", "scope": scope, "iss": ISSUER, "aud": aud,
               "iat": now, "exp": now + 120, "jti": str(uuid.uuid4())}
    return jwt.encode(payload, key, algorithm="ES256", headers={"kid": KID})


@pytest.fixture
def prod_client(jwks):
    # storage_mode=local with qdrant_local_path=None -> in-memory Qdrant (no disk), FakeRedis.
    app = create_app(prod_settings(jwks, qdrant_local_path=None))
    with TestClient(app) as client:
        yield client


# --------------------------------------------------------------------------- allowlist (production)

@pytest.mark.parametrize("method,path,body", LEGACY_ROUTES)
def test_production_blocks_every_legacy_route(prod_client, method, path, body):
    response = prod_client.request(method, path, json=body)
    assert response.status_code == 404
    assert response.json() == {"error": {"code": "not_found", "message": "The requested resource was not found."}}
    assert response.headers["cache-control"] == "no-store"
    assert response.headers["x-content-type-options"] == "nosniff"


@pytest.mark.parametrize("method,path,body", LEGACY_ROUTES)
def test_production_blocks_legacy_routes_even_with_a_valid_token(prod_client, key, method, path, body):
    if path.endswith("/history") and method == "GET":
        pytest.skip("with a header this is the allowlisted Team 4C history route")
    headers = {"Authorization": f"Bearer {token(key)}"}
    assert prod_client.request(method, path, json=body, headers=headers).status_code == 404


def test_production_canonical_routes_still_require_a_service_token(prod_client):
    # Reachable (not 404) but rejected without credentials.
    for method, path in [("POST", "/api/v1/query"), ("POST", "/api/v1/query/stream"),
                         ("POST", f"/api/v1/sessions/{SID}/seed"), ("DELETE", f"/api/v1/sessions/{SID}"),
                         ("POST", "/v1/ingest"), ("GET", "/v1/ingest/jobs/j1"), ("DELETE", "/v1/documents/d1")]:
        response = prod_client.request(method, path, json={})
        assert response.status_code == 401, (method, path, response.status_code)
        assert response.json()["error"]["code"] == "unauthorized"


def test_production_history_with_header_is_verified_not_legacy(prod_client, key):
    bad = prod_client.get(f"/api/v1/sessions/{SID}/history", headers={"Authorization": "Bearer not-a-token"})
    assert bad.status_code == 401
    wrong_audience = prod_client.get(f"/api/v1/sessions/{SID}/history",
                                     headers={"Authorization": f"Bearer {token(key, 'team4a-ingestion', 'ingest')}"})
    assert wrong_audience.status_code in (401, 403)
    ok = prod_client.get(f"/api/v1/sessions/{SID}/history", headers={"Authorization": f"Bearer {token(key)}"})
    assert ok.status_code == 404  # verified token, unknown session for this workspace
    assert ok.json()["error"]["code"] == "not_found"


def test_production_valid_token_reaches_query_route(prod_client, key):
    response = prod_client.post("/api/v1/query", json={}, headers={"Authorization": f"Bearer {token(key)}"})
    assert response.status_code == 422  # authenticated; body validation runs


def test_healthz_reveals_nothing(prod_client):
    response = prod_client.get("/healthz")
    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


def test_production_blocked_request_body_is_not_read(prod_client):
    # 32 MiB would trip the 16 MiB body guard (413) if the allowlist did not run first.
    response = prod_client.post("/api/v1/chat", content=b"x" * (32 * 1024 * 1024))
    assert response.status_code == 404


# --------------------------------------------------------------------------- startup validation

def test_production_refuses_to_start_without_service_keys():
    with pytest.raises(ProductionConfigError) as info:
        create_app(settings(environment="production"))
    assert "SERVICE_JWT_JWKS_FILE" in str(info.value)


def test_production_refuses_unreadable_jwks(tmp_path):
    with pytest.raises(ProductionConfigError):
        create_app(settings(environment="production", service_jwt_jwks_file=str(tmp_path / "missing.json"),
                            service_jwt_issuer=ISSUER))


def test_production_refuses_demo_storage(jwks):
    with pytest.raises(ProductionConfigError) as info:
        create_app(prod_settings(jwks, storage_mode="demo"))
    assert "STORAGE_MODE" in str(info.value)


def test_production_error_never_contains_setting_values(tmp_path):
    secret_path = str(tmp_path / "very-private-location" / "jwks.json")
    with pytest.raises(ProductionConfigError) as info:
        create_app(settings(environment="production", service_jwt_jwks_file=secret_path,
                            service_jwt_issuer="issuer-value-xyz"))
    assert "very-private-location" not in str(info.value)
    assert "issuer-value-xyz" not in str(info.value)


@pytest.mark.parametrize("value", ["production", "Production", " PRODUCTION "])
def test_environment_name_is_case_insensitive(value):
    with pytest.raises(ProductionConfigError):
        create_app(settings(environment=value))


# --------------------------------------------------------------------------- development unchanged

def test_development_keeps_workbench_available():
    app = create_app(settings(storage_mode="demo"))
    with TestClient(app) as client:
        assert client.get("/api/v1/foundation").status_code == 200
        assert client.get("/healthz").json() == {"status": "ok"}
        assert client.get("/openapi.json").status_code == 200


def test_development_can_disable_workbench_explicitly():
    app = create_app(settings(storage_mode="demo", legacy_workbench_enabled=False))
    with TestClient(app) as client:
        assert client.get("/api/v1/foundation").status_code == 404
        assert client.get("/healthz").status_code == 200


def test_production_ignores_attempt_to_reenable_workbench(jwks):
    s = prod_settings(jwks, legacy_workbench_enabled=True)
    assert legacy_workbench_enabled(s) is False
    with TestClient(create_app(s)) as client:
        assert client.get("/api/v1/foundation").status_code == 404


def test_route_allowed_table():
    assert route_allowed("GET", "/healthz", False)
    assert route_allowed("post", "/api/v1/query", False)
    assert route_allowed("GET", f"/api/v1/sessions/{SID}/history", True)
    assert not route_allowed("GET", f"/api/v1/sessions/{SID}/history", False)
    assert not route_allowed("GET", "/api/v1/sessions/a/b/history", True)
    assert not route_allowed("POST", "/api/v1/sessions", False)


@pytest.mark.parametrize("raw,expected", [("", None), ("  ", None), ("false", False), ("true", True)])
def test_workbench_flag_env_parsing(monkeypatch, raw, expected):
    monkeypatch.setenv("LEGACY_WORKBENCH_ENABLED", raw)
    assert Settings(_env_file=None).legacy_workbench_enabled is expected
