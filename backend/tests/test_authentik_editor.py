import asyncio
from typing import Any
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import pytest
from httpx import ASGITransport, AsyncClient
from pydantic import ValidationError

from camera_path.api import create_app
from camera_path.config import Settings
from camera_path.repositories import ProjectRepository
from camera_path.services.authentik_editor import BINDING_COOKIE
from camera_path.services.authentik_oidc import AuthentikOIDC, AuthentikSignInError

AUTH = "/api/v1/auth"
ORIGIN = "https://scene.example.test"
CALLBACK = AUTH + "/authentik/callback"
EDITOR = "existing@example.test"
PASSWORD = "a valid old password"
CONFIG: dict[str, Any] = dict(
    environment="production",
    auth_second_factor="authentik",
    auth_authentik_issuer="https://auth.example.test/application/o/camera-path/",
    auth_authentik_client_id="test-client",
    auth_authentik_client_secret="test-client-secret",
    auth_authentik_redirect_uri=ORIGIN + CALLBACK,
    auth_authentik_subject="approved-authentik-uuid",
    auth_authentik_editor=EDITOR,
)


@pytest.fixture
async def app(tmp_path):
    url = f"sqlite+aiosqlite:///{tmp_path / 'auth.sqlite3'}"
    repo = ProjectRepository(url)
    await repo.initialize()
    app = create_app(
        Settings(
            _env_file=None,
            database_url=url,
            library_directory=tmp_path / "library",
            jwt_secret="test-signing-key-with-at-least-thirty-two-bytes",
            **CONFIG,
        ),
        repo,
    )
    await app.state.auth_service.create_editor(EDITOR, PASSWORD)
    async with AsyncClient(transport=ASGITransport(app=app), base_url=ORIGIN) as client:
        yield client, app.state.auth_service
    await repo.close()


async def start(client, path="/cli/authorize?code=ABCD"):
    r = await client.post(AUTH + "/authentik/start", json={"return_path": path})
    assert r.status_code == 200
    assert r.headers["cache-control"] == "no-store"
    result = r.json()
    q = parse_qs(urlsplit(result["authorize_url"]).query)
    return q["state"][0], result["browser_binding"]


async def callback(client, state, binding, **query):
    return await client.get(
        CALLBACK,
        params={"code": "provider-code", "state": state} | query,
        headers={"Cookie": f"{BINDING_COOKIE}={binding}"},
    )


def successful_exchange(monkeypatch):
    calls = []

    async def exchange(self, client, **kwargs):
        calls.append(kwargs)
        await asyncio.sleep(0)
        assert kwargs["flow"].state == kwargs["state"]
        return self.subject

    monkeypatch.setattr(AuthentikOIDC, "exchange", exchange)
    return calls


async def test_authentik_login_is_bound_single_use_and_retains_editor(app, monkeypatch):
    c, auth = app
    async with auth.repository.sessions() as session:
        editor = await auth.repository.editor(session)
        assert editor is not None
        editor_user_id = editor.user_id
    calls = successful_exchange(monkeypatch)
    assert (await c.get(AUTH + "/method")).json() == {"method": "authentik"}
    assert (await c.get("/api/v1/projects")).status_code == 200
    assert (await c.get(AUTH + "/session")).status_code == 401
    state, binding = await start(c)
    assert (await callback(c, state, "x" * 43)).status_code == 401
    assert (await callback(c, state, "")).status_code == 401
    assert calls == []
    responses = await asyncio.gather(callback(c, state, binding), callback(c, state, binding))
    assert sorted(r.status_code for r in responses) == [200, 401]
    result = next(r.json() for r in responses if r.is_success)
    assert result["return_path"] == "/cli/authorize?code=ABCD" and len(calls) == 1
    token = result["access_token"]
    headers = {"Authorization": "Bearer " + token}
    principal = await auth.editor_principal(token)
    response = await c.get(AUTH + "/session", headers=headers)
    assert response.status_code == 200
    assert response.json() == {
        "username": EDITOR,
        "user_id": editor_user_id,
        "session_id": principal.session_id,
    }
    device = (await c.post(AUTH + "/cli/device")).json()
    decision = {"user_code": device["user_code"], "approve": True}
    assert (await c.post(AUTH + "/cli/decision", json=decision)).status_code == 401
    assert (await c.post(AUTH + "/cli/decision", json=decision, headers=headers)).status_code == 204
    issued = await c.post(AUTH + "/cli/token", json={"device_code": device["device_code"]})
    assert issued.is_success and issued.json()["worker_id"]
    assert (
        await c.post(
            AUTH + "/change-password",
            headers=headers,
            json={"current_password": PASSWORD, "new_password": "another good password"},
        )
    ).status_code == 409
    assert (await c.post(AUTH + "/logout", headers=headers)).status_code == 204
    assert (await c.get(AUTH + "/session", headers=headers)).status_code == 401
    assert (await callback(c, state, binding)).status_code == 401


async def test_authentik_editor_session_can_apply_but_device_access_cannot(app, monkeypatch):
    client, _ = app
    successful_exchange(monkeypatch)
    login = await callback(client, *(await start(client)))
    headers = {"Authorization": "Bearer " + login.json()["access_token"]}
    project = await client.post("/api/v1/projects", headers=headers, json={"name": "Review scene"})
    assert project.status_code == 201
    path = f"/api/v1/projects/{project.json()['id']}"
    pin = await client.post(
        path + "/comment-pins",
        headers=headers | {"If-Match": project.headers["etag"]},
        json={"text": "Review", "position": [0, 0, 0]},
    )
    assert pin.status_code == 201
    diff = path + f"/comment-pins/{pin.json()['id']}/thread/scene-diff"
    data = {"name": "Reviewed cube", "primitive": {"type": "cube"}}
    draft = await client.put(
        diff,
        headers=headers,
        json={
            "revision": 0,
            "operations": [
                {"op": "create_model", "object_id": str(uuid4()), "data": data},
            ],
        },
    )
    assert draft.status_code == 200
    device = (await client.post(AUTH + "/cli/device")).json()
    decision = {"user_code": device["user_code"], "approve": True}
    assert (await client.post(AUTH + "/cli/decision", json=decision, headers=headers)).is_success
    issued = await client.post(AUTH + "/cli/token", json={"device_code": device["device_code"]})
    assert issued.is_success
    reviewed = {"If-Match": pin.headers["etag"]}
    body = {"revision": draft.json()["revision"]}
    denied = await client.post(
        diff + "/apply",
        headers=reviewed | {"Authorization": "Bearer " + issued.json()["access_token"]},
        json=body,
    )
    assert denied.status_code == 401
    saved = await client.post(diff + "/apply", headers=headers | reviewed, json=body)
    assert saved.status_code == 200
    assert (await client.get(path + "/scene-objects")).json()[0]["name"] == data["name"]
    assert (await client.post(AUTH + "/logout", headers=headers)).status_code == 204
    revoked = await client.post(diff + "/apply", headers=headers | reviewed, json=body)
    assert revoked.status_code == 401


@pytest.mark.parametrize("revoke", ["removed", "rotated"])
async def test_existing_editor_must_still_match_at_callback(app, monkeypatch, revoke):
    c, auth = app
    successful_exchange(monkeypatch)
    state, binding = await start(c)
    async with auth.repository.sessions.begin() as s:
        editor = await auth.repository.editor(s)
        if revoke == "removed":
            await s.delete(editor)
        else:
            editor.credential_version = "different-version"
    assert (await callback(c, state, binding)).status_code == 401


async def test_legacy_login_and_invalid_requests_fail_closed(app, monkeypatch):
    c, _ = app
    challenge = "x" * 43
    assert (
        await c.post(AUTH + "/login", json={"username": EDITOR, "password": PASSWORD})
    ).status_code == 409
    assert (
        await c.post(AUTH + "/verify", json={"challenge_id": challenge, "code": "123456"})
    ).status_code == 409
    assert (await c.post(AUTH + "/resend", json={"challenge_id": challenge})).status_code == 409
    for path in [
        "https://outside.test/",
        "//outside.test/",
        "///outside.test/",
        "/%2Foutside.test",
        "/\\outside.test",
        "/api/v1/test",
        "/x/../api/v1/test",
        "/x%0d%0aevil",
    ]:
        assert (
            await c.post(AUTH + "/authentik/start", json={"return_path": path})
        ).status_code == 400
    state, binding = await start(c)

    async def fail(*args, **kwargs):
        raise AuthentikSignInError("internal provider error")

    monkeypatch.setattr(AuthentikOIDC, "exchange", fail)
    response = await callback(c, state, binding)
    assert response.status_code == 401 and "internal provider error" not in response.text
    assert (await callback(c, state, binding)).status_code == 401


def test_production_no_fallback_with_missing_provider_or_off():
    without_secret: dict[str, Any] = CONFIG | {"auth_authentik_client_secret": ""}
    with pytest.raises(ValidationError):
        Settings(_env_file=None, **without_secret)
    with pytest.raises(ValidationError):
        Settings(_env_file=None, environment="production", auth_second_factor="off")
