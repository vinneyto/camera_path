"""Exercise scoped API keys over the public REST and WebSocket interfaces."""

import json
import sqlite3
from uuid import uuid4

import pytest
from test_chat_assets import PNG
from test_cli_inference import WORKERS, attempt_path, pair, worker_request
from test_pass_inference import manifest, register_pass_worker, stage
from test_pass_jobs import JOBS, definition, pass_
from websockets.exceptions import ConnectionClosedError
from websockets.sync.client import connect

KEYS = "/api/v1/auth/api-keys"


def issue(backend, role, *, allow_destructive=False):
    response = backend.request(
        "POST",
        KEYS,
        201,
        json={"name": f"Fixture {role}", "role": role, "allow_destructive": allow_destructive},
    )
    assert response.headers["cache-control"] == "no-store"
    payload = response.json()
    token = payload.pop("api_key")
    return payload, {"Authorization": f"Bearer {token}"}


def test_api_key_management_requires_editor_session_and_keeps_only_digests(editor):
    b = editor
    b.request("GET", KEYS, 401, auth=False)
    b.request("POST", KEYS, 401, auth=False, json={"name": "Guest", "role": "agent"})
    agent, bearer = issue(b, "agent")
    worker, _ = issue(b, "worker")
    b.request("GET", KEYS, 401, headers=bearer, auth=False)
    b.request(
        "POST", KEYS, 401, headers=bearer, auth=False, json={"name": "Extra", "role": "worker"}
    )
    b.request("DELETE", f"{KEYS}/{worker['id']}", 401, headers=bearer, auth=False)
    listed = b.request("GET", KEYS).json()
    assert {row["id"]: row for row in listed} == {agent["id"]: agent, worker["id"]: worker}
    with sqlite3.connect(b.directory / "db.sqlite3") as database:
        digest = database.execute(
            "SELECT digest FROM api_keys WHERE id=?", (agent["id"],)
        ).fetchone()
    assert digest is not None and len(digest[0]) == 64
    assert digest[0] not in bearer["Authorization"]

    b.request("DELETE", f"{KEYS}/{agent['id']}", 204)
    b.request("DELETE", f"{KEYS}/{agent['id']}", 204)
    assert b.request("GET", KEYS).json() == [worker]
    b.request("POST", JOBS, 401, headers=bearer, auth=False, json={"definition": definition()})


def test_agent_deletion_requires_explicit_permission_and_keys_expire(editor):
    b = editor
    project = b.project()
    folder_headers = {"If-Match": project.get().headers["etag"]}
    key, agent = issue(b, "agent")
    assert not key["allow_destructive"] and key["expires_at"] > key["created_at"]
    b.request("DELETE", project.path, 403, auth=False, headers={**agent, **folder_headers})
    b.request("POST", project.path + "/reset", 403, auth=False, headers={**agent, **folder_headers})
    b.request(
        "POST",
        "/api/v1/library/bulk-delete",
        403,
        auth=False,
        headers=agent,
        json={"asset_ids": [str(uuid4())]},
    )
    _, administrator = issue(b, "agent", allow_destructive=True)
    b.request("DELETE", project.path, 204, auth=False, headers={**administrator, **folder_headers})
    with sqlite3.connect(b.directory / "db.sqlite3") as database:
        database.execute("UPDATE api_keys SET expires_at=0 WHERE id=?", (key["id"],))
    b.request("POST", JOBS, 401, auth=False, headers=agent, json={"definition": definition()})


@pytest.mark.parametrize("worker_mode", ["api_key", "device"])
def test_agent_submits_job_and_worker_claims_and_completes(editor, worker_mode):
    b = editor
    _, agent = issue(b, "agent")
    key, worker_key = issue(b, "worker")
    b.stop()
    b.start()
    worker = worker_key if worker_mode == "api_key" else pair(b)
    other_worker = pair(b) if worker_mode == "api_key" else worker_key
    worker_request(
        b,
        agent,
        "PUT",
        WORKERS + "/worker",
        401,
        json={"schema_version": 1, "capabilities": [], "pass_jobs": True},
    )
    b.request("POST", JOBS, 401, auth=False, headers=worker_key, json={"definition": definition()})
    b.request(
        "POST",
        JOBS,
        422,
        auth=False,
        headers=agent,
        json={"type": "generation", "input": {"prompt": "Chair"}, "start": True},
    )
    settings = b.request(
        "PATCH", "/api/v1/profile/settings", auth=False, headers=agent, json={"show_grid": False}
    )
    assert settings.json()["show_grid"] is False
    register_pass_worker(b, worker)
    register_pass_worker(b, other_worker)

    draft = b.request(
        "POST", JOBS, 201, auth=False, headers=agent, json={"definition": definition()}
    ).json()
    job_id = draft["id"]
    job = f"{JOBS}/{job_id}"
    plan = definition(
        pass_(
            "image",
            "generate_image",
            prompt="A chair",
        )
    )
    edited = b.request("PUT", job + "/definition", auth=False, headers=agent, json=plan).json()
    assert edited["definition"] == plan

    path = attempt_path(job_id)
    url = b.url.replace("http:", "ws:", 1) + WORKERS + "/commands"
    with connect(url, additional_headers=agent, open_timeout=5) as socket:
        with pytest.raises(ConnectionClosedError) as rejected:
            socket.recv(timeout=5)
        assert rejected.value.rcvd.code == 4401

    with connect(url, additional_headers=worker, open_timeout=5) as socket:
        b.request("POST", job + "/start", auth=False, headers=agent)
        assert json.loads(socket.recv(timeout=5))["job_id"] == job_id
        claim = worker_request(
            b, worker, "POST", path + "/claim", json={"claim_id": str(uuid4())}
        ).json()
        attempt = {"attempt_id": claim["attempt_id"]}
        worker_request(b, other_worker, "POST", path + "/heartbeat", 404, json=attempt)
        worker_request(b, worker, "POST", path + "/heartbeat", json=attempt)
        route = path + "/passes/image"
        worker_request(b, worker, "POST", route + "/start", json=attempt)
        upload = stage(b, worker, route, attempt, "png", PNG)
        asset = worker_request(
            b, worker, "POST", route + "/publish", json=manifest(attempt, "Chair", upload)
        ).json()
        worker_request(
            b,
            worker,
            "POST",
            route + "/complete",
            json={**attempt, "outputs": {"image": [{"asset_id": asset["id"]}]}},
        )
        completed = b.request("GET", job, auth=False, headers=agent).json()
        assert completed["status"] == "succeeded"
        assert completed["assets"][0]["id"] == asset["id"]

        b.request("DELETE", f"{KEYS}/{key['id']}", 204)
        worker_request(b, worker_key, "POST", path + "/heartbeat", 401, json=attempt)
        if worker_mode == "api_key":
            with pytest.raises(ConnectionClosedError) as revoked:
                while True:
                    socket.recv(timeout=8)
            assert revoked.value.rcvd.code == 4401
