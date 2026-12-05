"""P6: Team 4C service-token verification and the canonical error envelope.

Keys here are generated per test run; no real key is used or stored. Probe
routes are added to the real app only inside these tests.
"""
import base64
import json
import time
import uuid

import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from fastapi import Depends
from fastapi.testclient import TestClient

from app.core.auth import (ServiceAuthConfigError, ServiceJwtVerifier, ServicePrincipal, build_service_jwt_verifier,
                           load_jwks, require_service_principal)
from app.core.config import Settings
from app.core.errors import ApiError
from app.main import create_app
from app.models.canonical import CanonicalQueryRequest

ISSUER = "https://educopilot.internal"
KID = "test-kid-1"
INGEST = "team4a-ingestion"
QUERY = "team4b-query"


def _jwk(public_key, kid=KID):
    jwk = json.loads(jwt.algorithms.ECAlgorithm.to_jwk(public_key))
    jwk.update(kid=kid, use="sig", alg="ES256")
    return jwk


@pytest.fixture(scope="module")
def keys():
    return ec.generate_private_key(ec.SECP256R1()), ec.generate_private_key(ec.SECP256R1())


@pytest.fixture
def jwks_file(tmp_path, keys):
    path = tmp_path / "jwks.json"
    path.write_text(json.dumps({"keys": [_jwk(keys[0].public_key())]}), encoding="utf-8")
    return path


def claims(**overrides):
    now = int(time.time())
    base = {"sub": "user-1", "workspace_id": "ws-1", "scope": "ingest", "iss": ISSUER, "aud": INGEST,
            "iat": now, "exp": now + 300, "jti": str(uuid.uuid4())}
    base.update(overrides)
    return {k: v for k, v in base.items() if v is not None}


def mint(private_key, payload=None, kid=KID, alg="ES256", headers=None):
    hdr = {"kid": kid} if kid is not None else {}
    hdr.update(headers or {})
    return jwt.encode(payload or claims(), private_key, algorithm=alg, headers=hdr)


def make_app(jwks_path, issuer=ISSUER):
    settings = Settings(_env_file=None, storage_mode="demo", vector_size=4, ollama_enabled=False,
                        service_jwt_jwks_file=str(jwks_path) if jwks_path else None, service_jwt_issuer=issuer)
    app = create_app(settings)

    def describe(p: ServicePrincipal):
        return {"sub": p.subject, "workspace_id": p.workspace_id, "scope": p.scope, "aud": p.audience}

    @app.get("/v1/_p6_probe")
    def ingest_probe(principal: ServicePrincipal = Depends(require_service_principal(INGEST))):
        return describe(principal)

    @app.post("/api/v1/query/_p6_probe")
    def query_probe(body: CanonicalQueryRequest,
                    principal: ServicePrincipal = Depends(require_service_principal(QUERY))):
        return describe(principal)

    @app.get("/v1/_p6_boom")
    def boom():
        raise RuntimeError("secret internal detail C:\\Users\\someone")

    return app


@pytest.fixture
def client(jwks_file):
    with TestClient(make_app(jwks_file), raise_server_exceptions=False) as c:
        yield c


def get(client, token, path="/v1/_p6_probe"):
    return client.get(path, headers={"Authorization": f"Bearer {token}"})


def assert_error(response, status, code):
    assert response.status_code == status, response.text
    body = response.json()
    assert set(body) == {"error"}
    assert body["error"]["code"] == code
    assert isinstance(body["error"]["message"], str)
    return body


# ----------------------------------------------------------------- accepted tokens
def test_valid_ingest_token_gives_principal_from_token(client, keys):
    r = get(client, mint(keys[0]))
    assert r.status_code == 200
    assert r.json() == {"sub": "user-1", "workspace_id": "ws-1", "scope": "ingest", "aud": INGEST}


def test_valid_query_token_and_body_cannot_choose_workspace(client, keys):
    token = mint(keys[0], claims(aud=QUERY, scope="query", workspace_id="ws-from-token"))
    r = client.post("/api/v1/query/_p6_probe", headers={"Authorization": f"Bearer {token}"},
                    json={"query": "What is RAG?", "session_id": None, "retrieval_config": None})
    assert r.status_code == 200
    assert r.json()["workspace_id"] == "ws-from-token"
    token = mint(keys[0], claims(aud=QUERY, scope="query", workspace_id="ws-from-token"))
    r = client.post("/api/v1/query/_p6_probe", headers={"Authorization": f"Bearer {token}"},
                    json={"query": "q", "workspace_id": "ws-attacker"})
    body = assert_error(r, 422, "invalid_request")
    assert "body.workspace_id" in body["error"]["fields"]


def test_mongo_object_id_and_uuid_workspaces_are_accepted(client, keys):
    for ws in ("65f1c2a9e4b0a1b2c3d4e5f6", str(uuid.uuid4())):
        assert get(client, mint(keys[0], claims(workspace_id=ws))).json()["workspace_id"] == ws


# ----------------------------------------------------------------- rejected tokens
@pytest.mark.parametrize("change", [
    {"iss": "https://evil.example"},
    {"exp": int(time.time()) - 120, "iat": int(time.time()) - 200},
    {"iat": int(time.time()) + 600, "exp": int(time.time()) + 700},
    {"exp": int(time.time()) + 3600},
    {"workspace_id": "../other"},
    {"workspace_id": ""},
    {"workspace_id": 42},
    {"workspace_id": "w" * 129},
    {"sub": ""},
    {"jti": "has space"},
    {"scope": None},
    {"workspace_id": None},
    {"sub": None},
    {"jti": None},
    {"exp": None},
    {"iat": None},
    {"iss": None},
])
def test_invalid_claims_are_401(client, keys, change):
    r = get(client, mint(keys[0], claims(**change)))
    assert_error(r, 401, "unauthorized")
    assert r.headers.get("www-authenticate") == "Bearer"


@pytest.mark.parametrize("change", [{"aud": QUERY}, {"aud": [INGEST, QUERY]}, {"scope": "query"}, {"aud": None}])
def test_wrong_audience_or_scope_is_rejected(client, keys, change):
    r = get(client, mint(keys[0], claims(**change)))
    assert r.status_code in (401, 403)
    assert r.json()["error"]["code"] in ("unauthorized", "forbidden")


def test_query_token_cannot_be_used_for_ingest(client, keys):
    assert_error(get(client, mint(keys[0], claims(aud=QUERY, scope="query"))), 403, "forbidden")


def test_tampered_signature(client, keys):
    header, payload, signature = mint(keys[0]).split(".")
    flipped = ("B" if signature[0] == "A" else "A") + signature[1:]
    assert_error(get(client, f"{header}.{payload}.{flipped}"), 401, "unauthorized")


def test_tampered_payload(client, keys):
    header, payload, signature = mint(keys[0]).split(".")
    data = json.loads(base64.urlsafe_b64decode(payload + "=="))
    data["workspace_id"] = "ws-other"
    forged = base64.urlsafe_b64encode(json.dumps(data).encode()).rstrip(b"=").decode()
    assert_error(get(client, f"{header}.{forged}.{signature}"), 401, "unauthorized")


def test_unknown_key_and_unknown_or_missing_kid(client, keys):
    assert_error(get(client, mint(keys[1])), 401, "unauthorized")                   # other key, same kid
    assert_error(get(client, mint(keys[1], kid="other-kid")), 401, "unauthorized")
    assert_error(get(client, mint(keys[0], kid=None)), 401, "unauthorized")


def test_algorithm_confusion_and_none(client, keys):
    public_pem = keys[0].public_key().public_bytes(serialization.Encoding.PEM,
                                                   serialization.PublicFormat.SubjectPublicKeyInfo)
    header = base64.urlsafe_b64encode(json.dumps({"alg": "HS256", "kid": KID, "typ": "JWT"}).encode()).rstrip(b"=")
    payload = base64.urlsafe_b64encode(json.dumps(claims()).encode()).rstrip(b"=")
    import hashlib
    import hmac
    sig = base64.urlsafe_b64encode(hmac.new(public_pem, header + b"." + payload, hashlib.sha256).digest()).rstrip(b"=")
    assert_error(get(client, (header + b"." + payload + b"." + sig).decode()), 401, "unauthorized")
    none_header = base64.urlsafe_b64encode(json.dumps({"alg": "none", "kid": KID}).encode()).rstrip(b"=")
    assert_error(get(client, (none_header + b"." + payload + b".").decode()), 401, "unauthorized")
    p384 = ec.generate_private_key(ec.SECP384R1())
    assert_error(get(client, mint(p384, alg="ES384")), 401, "unauthorized")


def test_key_carrying_headers_are_rejected(client, keys):
    attacker = ec.generate_private_key(ec.SECP256R1())
    token = mint(attacker, headers={"jwk": _jwk(attacker.public_key())})
    assert_error(get(client, token), 401, "unauthorized")
    assert_error(get(client, mint(keys[0], headers={"jku": "https://evil.example/jwks"})), 401, "unauthorized")


def test_replayed_token_is_rejected(client, keys):
    token = mint(keys[0])
    assert get(client, token).status_code == 200
    assert_error(get(client, token), 401, "unauthorized")


@pytest.mark.parametrize("header", [None, "", "Bearer", "Bearer ", "Basic abc", "Token abc", "Bearer a b", "Bearer x.y"])
def test_missing_or_malformed_authorization_header(client, header):
    headers = {} if header is None else {"Authorization": header}
    r = client.get("/v1/_p6_probe", headers=headers)
    assert_error(r, 401, "unauthorized")


def test_errors_never_echo_token_or_exception_text(client, keys):
    token = mint(keys[1])
    r = get(client, token)
    assert token not in r.text and "kid" not in r.text.lower()
    r = client.get("/v1/_p6_boom")
    assert_error(r, 500, "internal")
    assert "secret" not in r.text and "Users" not in r.text
    assert_error(client.get("/v1/no-such-route"), 404, "not_found")


def test_legacy_routes_keep_their_error_format(client):
    r = client.post("/api/v1/chat", json={"query": "x", "unexpected": 1})
    assert r.status_code == 422 and "detail" in r.json()
    assert "detail" in client.get("/api/v1/does-not-exist").json()


# ----------------------------------------------------------------- fail closed on key configuration
@pytest.mark.parametrize("content", [
    None,                                                       # file missing
    "not json",
    json.dumps({"keys": []}),
    json.dumps({"keys": [{"kty": "RSA", "kid": KID, "n": "x", "e": "AQAB"}]}),
    json.dumps({"keys": [{"kty": "oct", "kid": KID, "k": "c2VjcmV0"}]}),
])
def test_bad_key_files_fail_closed_with_503(tmp_path, keys, content):
    path = tmp_path / "jwks.json"
    if content is not None:
        path.write_text(content, encoding="utf-8")
    with TestClient(make_app(path), raise_server_exceptions=False) as c:
        assert_error(get(c, mint(keys[0])), 503, "auth_unavailable")
        assert c.get("/api/v1/foundation").status_code == 200        # legacy routes still work


def test_private_key_in_jwks_is_refused(tmp_path, keys):
    jwk = json.loads(jwt.algorithms.ECAlgorithm.to_jwk(keys[0]))      # includes "d"
    jwk["kid"] = KID
    path = tmp_path / "jwks.json"
    path.write_text(json.dumps({"keys": [jwk]}), encoding="utf-8")
    with pytest.raises(ServiceAuthConfigError):
        load_jwks(path)
    with TestClient(make_app(path), raise_server_exceptions=False) as c:
        assert_error(get(c, mint(keys[0])), 503, "auth_unavailable")


def test_missing_settings_fail_closed(jwks_file, keys):
    for jwks, issuer in ((None, ISSUER), (jwks_file, None), (jwks_file, "")):
        with TestClient(make_app(jwks, issuer), raise_server_exceptions=False) as c:
            assert_error(get(c, mint(keys[0])), 503, "auth_unavailable")


def test_wrong_curve_key_is_refused(tmp_path):
    jwk = _jwk(ec.generate_private_key(ec.SECP384R1()).public_key())
    path = tmp_path / "jwks.json"
    path.write_text(json.dumps({"keys": [jwk]}), encoding="utf-8")
    with pytest.raises(ServiceAuthConfigError):
        load_jwks(path)


def test_build_verifier_and_lifetime_limit(jwks_file, keys):
    settings = Settings(_env_file=None, service_jwt_jwks_file=str(jwks_file), service_jwt_issuer=ISSUER,
                        service_jwt_max_ttl_seconds=60)
    verifier = build_service_jwt_verifier(settings)
    assert isinstance(verifier, ServiceJwtVerifier) and verifier.key_ids == [KID]
    now = int(time.time())
    with pytest.raises(ApiError):
        verifier.verify(mint(keys[0], claims(iat=now, exp=now + 300)), INGEST)
    assert verifier.verify(mint(keys[0], claims(iat=now, exp=now + 60)), INGEST).workspace_id == "ws-1"
