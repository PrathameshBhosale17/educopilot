"""P6 cross-language checks against Team 4C's real signing code and real public key.

These tests run only when the P6 script provides their inputs (they are skipped
otherwise, so the normal suite never needs network, Node or 4C's files):

- INTEROP_TOKENS_FILE: JSON written by team4c/scripts/interop-generate-tokens.ts,
  i.e. tokens minted by 4C's actual ``mintServiceJwt`` with a throwaway key pair
  (only the PUBLIC half is in the file).
- TEAM4C_JWKS_FILE (+ TEAM4C_SERVICE_JWT_ISSUER): the JWKS built from Team 4C's
  real public key file. No private key is ever read by these tests.
"""
import json
import os

import jwt
import pytest
from cryptography.hazmat.primitives import serialization

from app.core.auth import ServiceJwtVerifier, load_jwks
from app.core.errors import ApiError

TOKENS = os.environ.get("INTEROP_TOKENS_FILE")
JWKS = os.environ.get("TEAM4C_JWKS_FILE")


@pytest.fixture(scope="module")
def vectors():
    if not TOKENS:
        pytest.skip("INTEROP_TOKENS_FILE not set (provided by the P6 script)")
    with open(TOKENS, encoding="utf-8") as fh:
        return json.load(fh)


def _verifier(vectors):
    public = serialization.load_pem_public_key(vectors["publicKeySpkiPem"].encode())
    jwk = json.loads(jwt.algorithms.ECAlgorithm.to_jwk(public))
    return ServiceJwtVerifier({vectors["kid"]: jwt.PyJWK(jwk, algorithm="ES256").key}, vectors["issuer"])


def _rejected(verifier, token, audience, status):
    with pytest.raises(ApiError) as info:
        verifier.verify(token, audience)
    assert info.value.status == status


def test_tokens_minted_by_4c_verify(vectors):
    verifier = _verifier(vectors)
    ingest = verifier.verify(vectors["ingestToken"], "team4a-ingestion")
    assert (ingest.workspace_id, ingest.subject, ingest.scope) == ("ws-interop-1", "user-interop-1", "ingest")
    query = verifier.verify(vectors["queryToken"], "team4b-query")
    assert (query.workspace_id, query.subject, query.scope) == ("ws-interop-2", "user-interop-2", "query")


def test_bad_4c_tokens_are_rejected(vectors):
    verifier = _verifier(vectors)
    _rejected(verifier, vectors["modifiedIngestToken"], "team4a-ingestion", 401)
    _rejected(verifier, vectors["expiredIngestToken"], "team4a-ingestion", 401)
    _rejected(verifier, vectors["unknownKidIngestToken"], "team4a-ingestion", 401)


def test_4c_token_wrong_audience_and_replay(vectors):
    verifier = _verifier(vectors)
    _rejected(verifier, vectors["ingestToken"], "team4b-query", 403)
    assert verifier.verify(vectors["ingestToken"], "team4a-ingestion").workspace_id == "ws-interop-1"
    _rejected(verifier, vectors["ingestToken"], "team4a-ingestion", 401)        # second use


def test_team4c_real_public_key_loads():
    if not JWKS:
        pytest.skip("TEAM4C_JWKS_FILE not set (provided by the P6 script)")
    keys = load_jwks(JWKS)
    assert len(keys) == 1
    issuer = os.environ.get("TEAM4C_SERVICE_JWT_ISSUER", "")
    assert issuer.strip(), "Team 4C issuer must be configured alongside its key"
    assert ServiceJwtVerifier(keys, issuer).key_ids == sorted(keys)
