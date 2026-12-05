"""P8: Team 4C session routes - workspace-scoped keys, seed/history/delete, legacy coexistence."""
import uuid

from tests._p8_support import A, B, FakeChat, answer_json, auth, p8_app, pdf_chunk, query_body


def msgs(*pairs):
    out = []
    for q, a in pairs:
        out += [{"role": "user", "content": q}, {"role": "assistant", "content": a, "timestamp": 1730000000.5}]
    return out


def seed(client, sid, turns, workspace=A):
    return client.post(f"/api/v1/sessions/{sid}/seed", json={"turns": turns}, headers=auth(workspace))


def history(client, sid, workspace=A):
    return client.get(f"/api/v1/sessions/{sid}/history", headers=auth(workspace))


def test_unknown_and_malformed_sessions(tmp_path):
    with p8_app(tmp_path, FakeChat()) as (client, *_):
        r = history(client, uuid.uuid4())
        assert r.status_code == 404 and r.json()["error"]["code"] == "not_found"
        for bad in ("not-a-uuid", "00000000-0000-1000-8000-000000000000"):
            r = history(client, bad)
            assert r.status_code == 422 and r.json()["error"]["code"] == "invalid_request"
            assert client.delete(f"/api/v1/sessions/{bad}", headers=auth(A)).status_code == 422


def test_seed_then_history_and_no_overwrite(tmp_path):
    with p8_app(tmp_path, FakeChat()) as (client, *_):
        sid = str(uuid.uuid4())
        r = seed(client, sid, msgs(("What is RAG?", "Retrieval augmented generation [1]."), ("Why?", "Grounding.")))
        assert r.status_code == 200 and r.json() == {"session_id": sid, "seeded": True, "turn_count": 2}
        body = history(client, sid).json()
        assert body["session_id"] == sid and [t["query"] for t in body["turns"]] == ["What is RAG?", "Why?"]
        r = seed(client, sid, msgs(("other", "overwrite attempt")))
        assert r.status_code == 409 and r.json()["error"]["code"] == "conflict"
        assert [t["query"] for t in history(client, sid).json()["turns"]] == ["What is RAG?", "Why?"]


def test_seed_never_overwrites_a_session_created_by_a_query(tmp_path):
    raw = answer_json("Atlas stores documents [C1].", ["C1"])
    with p8_app(tmp_path, FakeChat(raw)) as (client, _, store, collection):
        store.upsert_tenant_batch(collection, A, [pdf_chunk(A, "docA", 0, "Atlas stores documents", 1)])
        sid = str(uuid.uuid4())
        client.post("/api/v1/query", json=query_body(session_id=sid), headers=auth(A))
        assert seed(client, sid, msgs(("x", "y"))).status_code == 409
        assert [t["query"] for t in history(client, sid).json()["turns"]] == ["Atlas"]


def test_seed_validation_and_pairing(tmp_path):
    with p8_app(tmp_path, FakeChat()) as (client, *_):
        assert seed(client, uuid.uuid4(), msgs(*[("q", "a")] * 10) + [{"role": "user", "content": "x"}]).status_code == 422
        assert seed(client, uuid.uuid4(), [{"role": "system", "content": "x"}]).status_code == 422
        assert seed(client, uuid.uuid4(), []).status_code == 422
        r = client.post(f"/api/v1/sessions/{uuid.uuid4()}/seed", json={"turns": msgs(("q", "a")), "workspace_id": B},
                        headers=auth(A))
        assert r.status_code == 422 and r.json()["error"]["code"] == "invalid_request"
        sid = str(uuid.uuid4())
        turns = [{"role": "user", "content": "dropped"}, {"role": "user", "content": "x" * 3000},
                 {"role": "assistant", "content": "answer"}, {"role": "assistant", "content": "orphan"}]
        assert seed(client, sid, turns).json()["turn_count"] == 1
        [turn] = history(client, sid).json()["turns"]
        assert turn["query"] == "x" * 2000 and turn["answer"] == "answer"


def test_foreign_workspace_cannot_read_seed_over_or_delete(tmp_path):
    with p8_app(tmp_path, FakeChat()) as (client, app, *_):
        sid = str(uuid.uuid4())
        assert seed(client, sid, msgs(("a1", "b1"), ("a2", "b2"))).status_code == 200
        assert history(client, sid, B).status_code == 404
        r = client.delete(f"/api/v1/sessions/{sid}", headers=auth(B))
        assert r.status_code == 200 and r.json() == {"deleted": False}
        assert seed(client, sid, msgs(("mine", "B only")), B).json() == {"session_id": sid, "seeded": True, "turn_count": 1}
        assert [t["query"] for t in history(client, sid).json()["turns"]] == ["a1", "a2"]
        assert [t["query"] for t in history(client, sid, B).json()["turns"]] == ["mine"]
        keys = set(app.state.conversations.client.keys("*"))
        assert {f"tenant_session:{A}:{sid}", f"tenant_session:{B}:{sid}"} <= keys


def test_delete_is_scoped_and_repeatable(tmp_path):
    with p8_app(tmp_path, FakeChat()) as (client, *_):
        sid = str(uuid.uuid4())
        seed(client, sid, msgs(("q", "a")))
        seed(client, sid, msgs(("q", "a")), B)
        assert client.delete(f"/api/v1/sessions/{sid}", headers=auth(A)).json() == {"deleted": True}
        assert history(client, sid).status_code == 404
        assert client.delete(f"/api/v1/sessions/{sid}", headers=auth(A)).json() == {"deleted": False}
        assert history(client, sid, B).status_code == 200                       # B's session untouched


def test_legacy_history_without_header_is_unchanged_and_cannot_see_tenant_sessions(tmp_path):
    with p8_app(tmp_path, FakeChat()) as (client, *_):
        legacy = client.post("/api/v1/sessions").json()["session_id"]
        assert client.post(f"/api/v1/sessions/{legacy}/turns", json={"query": "q", "answer": "a"}).status_code == 200
        r = client.get(f"/api/v1/sessions/{legacy}/history")
        assert r.status_code == 200 and len(r.json()["turns"]) == 1 and "exists" in r.json()
        r = client.get("/api/v1/sessions/not-a-uuid/history")
        assert r.status_code == 422 and "detail" in r.json()
        tenant = str(uuid.uuid4())
        seed(client, tenant, msgs(("secret question", "secret answer")))
        r = client.get(f"/api/v1/sessions/{tenant}/history")                    # no header: legacy keys only
        assert r.status_code == 200 and r.json()["turns"] == [] and "secret" not in r.text
        assert history(client, legacy).status_code == 404                       # 4C cannot see legacy sessions


def test_invalid_header_on_history_never_falls_back_to_legacy(tmp_path):
    with p8_app(tmp_path, FakeChat()) as (client, *_):
        legacy = client.post("/api/v1/sessions").json()["session_id"]
        for header in ("Bearer bad", "Basic x", "Bearer a.b.c"):
            r = client.get(f"/api/v1/sessions/{legacy}/history", headers={"Authorization": header})
            assert r.status_code == 401 and r.json()["error"]["code"] == "unauthorized"
