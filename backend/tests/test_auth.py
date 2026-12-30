import json
import time
from copy import deepcopy
from types import SimpleNamespace
from uuid import uuid4

import jwt
import pytest
from fastapi.routing import APIRoute
from httpx import ASGITransport, AsyncClient

from camera_path.api import create_app
from camera_path.config import Settings
from camera_path.dev import library_routes
from camera_path.models import Anchor, Project, ScenePoint
from camera_path.repositories import ProjectRepository
from camera_path.routers import (
    anchors,
    auth,
    chat_attachments,
    comment_pins,
    jobs,
    library,
    profile,
    projects,
    resources,
    scene_objects,
    scene_points,
    timelines,
    trajectory,
)
from camera_path.routers.auth import require_client, require_editor
from camera_path.services.job_pass_models import JOB_DEFINITION_EXAMPLE

SECRET = "test-secret-with-at-least-thirty-two-bytes"
PASSWORD = "correct horse battery staple"


@pytest.fixture
async def auth_app(tmp_path):
    repo = ProjectRepository(f"sqlite+aiosqlite:///{tmp_path / 'auth.sqlite3'}")
    await repo.initialize()
    app = create_app(
        Settings(
            _env_file=None,
            jwt_secret=SECRET,
            auth_second_factor="off",
            library_directory=tmp_path / "library",
        ),
        repo,
    )
    await app.state.auth_service.create_editor("leonid@example.com", PASSWORD)
    yield app
    await repo.close()


async def sign_in(client):
    result = await client.post(
        "/api/v1/auth/login", json={"username": "leonid@example.com", "password": PASSWORD}
    )
    assert result.status_code == 200
    return result.json()["access_token"]


async def agent_bearer(client, editor, *, allow_destructive=False):
    response = await client.post(
        "/api/v1/auth/api-keys",
        headers=editor,
        json={"name": "Test agent", "role": "agent", "allow_destructive": allow_destructive},
    )
    assert response.status_code == 201, response.text
    return {"Authorization": f"Bearer {response.json()['api_key']}"}


def thread_submission_path(pin=""):
    return f"/api/v1/projects/p/comment-pins{pin}/thread"


@pytest.mark.parametrize("pin", ["", "/pin"])
async def test_comment_submission_denials_do_not_receive_body(auth_app, pin):
    async with AsyncClient(transport=ASGITransport(app=auth_app), base_url="http://test") as client:
        editor = {"Authorization": f"Bearer {await sign_in(client)}"}
        unbound = await agent_bearer(client, editor, allow_destructive=True)

        async def no_body():
            pytest.fail("Unauthorized comment request read the body")
            yield b"{}"

        for credentials in ({}, {"Authorization": "Bearer invalid"}, unbound):
            response = await client.post(
                thread_submission_path(pin),
                headers={"Content-Type": "application/json", **credentials},
                content=no_body(),
            )
            assert response.status_code == 401


@pytest.mark.parametrize("pin", ["", "/pin"])
async def test_comment_submission_stream_limit_and_authenticated_validation(
    auth_app, monkeypatch, pin
):
    async with AsyncClient(transport=ASGITransport(app=auth_app), base_url="http://test") as client:
        editor = {"Authorization": f"Bearer {await sign_in(client)}"}
        keys = auth_app.state.api_key_service
        agent = {"Authorization": f"Bearer {await keys.issue_local_agent(1000)}"}
        headers = {"If-Match": '"0"', "Content-Type": "application/json"}
        path = thread_submission_path(pin)
        for credentials in (editor, agent):
            bad_json = await client.post(path, headers={**headers, **credentials}, content=b"{")
            assert bad_json.status_code == 422
            data = {"text": " ", "client_message_id": str(uuid4())}
            if not pin:
                data["position"] = [0, 0, 0]
            bad_fields = await client.post(path, headers={**headers, **credentials}, json=data)
            assert bad_fields.status_code == 422
            assert any(
                item["location"] == ["body", "text"] for item in bad_fields.json()["field_errors"]
            )

        # Exercise cumulative ASGI bytes with tiny chunks and no Content-Length.
        monkeypatch.setattr(comment_pins, "MAX_COMMENT_SUBMISSION_BYTES", 8)

        async def chunks():
            yield b"{   "
            yield b"    "
            yield b"}"
            pytest.fail("Stream was read beyond the cap")

        capped = await client.post(
            path,
            headers={**headers, **agent},
            content=chunks(),
        )
        assert capped.status_code == 413


async def test_comment_annotation_keeps_separate_body_cap(auth_app, monkeypatch):
    monkeypatch.setattr(comment_pins, "MAX_ANNOTATED_REQUEST_BYTES", 8)
    async with AsyncClient(transport=ASGITransport(app=auth_app), base_url="http://test") as client:
        headers = {
            "Authorization": f"Bearer {await sign_in(client)}",
            "If-Match": '"0"',
            "Content-Type": "application/json",
        }

        async def chunks(*, capped):
            yield b"{   "
            yield b"    "
            yield b"}"
            if capped:
                pytest.fail("Stream was read beyond the cap")

        path = thread_submission_path("/pin")
        rejected = await client.post(
            f"{path}/messages/reply/annotation", headers=headers, content=chunks(capped=True)
        )
        assert rejected.status_code == 413
        validated = await client.post(path, headers=headers, content=chunks(capped=False))
        assert validated.status_code == 422


async def test_local_agent_destructive_permission_on_comment_pin_api(auth_app):
    keys = auth_app.state.api_key_service
    async with AsyncClient(transport=ASGITransport(app=auth_app), base_url="http://test") as client:
        editor = {"Authorization": f"Bearer {await sign_in(client)}"}
        project = (
            await client.post("/api/v1/projects", headers=editor, json={"name": "Pins"})
        ).json()
        path = f"/api/v1/projects/{project['id']}/comment-pins"
        etag = (await client.get(path)).headers["etag"]
        created = await client.post(
            path, headers={**editor, "If-Match": etag}, json={"position": [1, 2, 3], "text": "Pin"}
        )
        assert created.status_code == 201
        pin = f"{path}/{created.json()['id']}"
        current = created.headers["etag"]

        owner = (await client.get("/api/v1/auth/session", headers=editor)).json()["user_id"]
        first = (await client.get(f"{pin}/thread", headers=editor)).json()["messages"][0]
        assert first["author_id"] == owner

        def bearer(token):
            return {"Authorization": f"Bearer {token}"}

        async def delete_pin(token, revision):
            return await client.delete(pin, headers={**bearer(token), "If-Match": revision})

        standard = await keys.issue_local_agent(1000)
        assert (await delete_pin(standard, current)).status_code == 403
        granted = await keys.issue_local_agent(1000, allow_destructive=True)
        assert (await delete_pin(standard, current)).status_code == 401
        assert (await delete_pin(granted, etag)).status_code == 409
        workflow = await client.put(
            f"{pin}/thread/workflow",
            headers={**bearer(granted), "If-Match": current},
            json={"status": "done", "solution": "Explicit solution"},
        )
        assert workflow.status_code == 200
        current = workflow.headers["etag"]
        solution = (await client.get(f"{pin}/thread", headers=editor)).json()["messages"][-1]
        assert solution["author_id"] == owner and solution["author_kind"] == "local_agent"
        assert solution["is_solution"] and solution["attachments"] == []
        assert len((await client.get(path)).json()) == 1
        management = "/api/v1/auth/api-keys"
        assert (await client.get(management, headers=bearer(granted))).status_code == 401
        assert (
            await client.post(
                management,
                headers=bearer(granted),
                json={"name": "Self grant", "role": "agent", "allow_destructive": True},
            )
        ).status_code == 401
        assert (await delete_pin(granted, current)).status_code == 204
        assert (await client.get(path)).json() == []

        await keys.remove_local_agent_destructive_permission(1000)
        current = (await client.get(path)).headers["etag"]
        created = await client.post(
            path,
            headers={**bearer(granted), "If-Match": current},
            json={"position": [1, 2, 3], "text": "Another pin"},
        )
        assert created.status_code == 201
        pin = f"{path}/{created.json()['id']}"
        current = created.headers["etag"]
        assert (await delete_pin(granted, current)).status_code == 403
        first = (await client.get(f"{pin}/thread", headers=editor)).json()["messages"][0]
        assert first["author_id"] == owner
        key_id = await keys.principal(granted, "agent")
        # Documented safe rollback probe: empty JSON cannot create a job and
        # distinguishes an authenticated key from a revoked one.
        job_probe = "/api/v1/jobs"
        assert (await client.post(job_probe, headers=bearer(granted), json={})).status_code == 422
        assert (await client.delete(f"{management}/{key_id}", headers=editor)).status_code == 204
        assert (await delete_pin(granted, current)).status_code == 401
        assert (await client.post(job_probe, headers=bearer(granted), json={})).status_code == 401


@pytest.mark.parametrize("suffix", ["", "/stream"], ids=["json", "sse"])
@pytest.mark.parametrize("role", ["standard-key", "destructive-key", "editor"])
async def test_chat_enforces_tool_permissions(auth_app, monkeypatch, role, suffix):
    point = ScenePoint(label="Point", position=(1, 2, 3))
    anchor = Anchor(label="Anchor", surface_position=(0, 0, 0))
    repository = auth_app.state.project_repository
    project = await repository.create(
        Project(scene_points={point.id: point}, anchors={anchor.id: anchor})
    )
    allowed = role != "standard-key"
    calls = [
        ("delete_scene_point", {"id": point.id, "cascade": False}),
        ("delete_anchor", {"id": anchor.id}),
        ("set_default_speed", {"speed": 2}),
    ]
    outputs = []

    async def respond(*, input, tools, stream=False, **_):
        if calls:
            name, arguments = calls.pop(0)
            assert (name in {tool["name"] for tool in tools}) == (
                allowed or name == "set_default_speed"
            )
            response = SimpleNamespace(
                output=[
                    SimpleNamespace(
                        type="function_call",
                        name=name,
                        arguments=json.dumps(arguments),
                        call_id=name,
                    )
                ],
                output_text="",
            )
        else:
            outputs.extend(
                json.loads(item["output"])
                for item in input
                if isinstance(item, dict) and item.get("type") == "function_call_output"
            )
            response = SimpleNamespace(output=[], output_text="Done")

        async def events():
            yield SimpleNamespace(type="response.completed", response=response)

        return events() if stream else response

    auth_app.state.trajectory_agent.api_key = "test-only"
    monkeypatch.setattr(
        "camera_path.agent.trajectory_agent.AsyncOpenAI",
        lambda **_: SimpleNamespace(responses=SimpleNamespace(create=respond)),
    )
    async with AsyncClient(transport=ASGITransport(app=auth_app), base_url="http://test") as client:
        editor = {"Authorization": f"Bearer {await sign_in(client)}"}
        headers = (
            editor
            if role == "editor"
            else await agent_bearer(client, editor, allow_destructive=allowed)
        )
        response = await client.post(
            f"/api/v1/projects/{project.id}/chat/messages{suffix}",
            headers={**headers, "If-Match": f'"{project.revision}"'},
            json={"id": "chat-permissions", "message": "Edit the scene"},
        )
    assert response.status_code == 200, response.text
    assert "Done" in response.text
    assert len(outputs) == 3
    assert [output.get("status") == "error" for output in outputs] == [
        not allowed,
        not allowed,
        False,
    ]
    if not allowed:
        assert all("destructive operations" in output["error"] for output in outputs[:2])
    saved = await repository.get(project.id)
    assert (point.id in saved.scene_points) == (not allowed)
    assert (anchor.id in saved.anchors) == (not allowed)
    assert saved.motion_profile.default_speed == 2


async def test_agent_needs_destructive_permission_to_start_anchor_replacement(auth_app):
    anchor = Anchor(label="Anchor", surface_position=(0, 0, 0), lift=1)
    project = await auth_app.state.project_repository.create(Project(anchors={anchor.id: anchor}))
    definition = deepcopy(JOB_DEFINITION_EXAMPLE)
    definition["passes"][-1]["input"].update(project_id=project.id, anchor_id=anchor.id)
    base = "/api/v1/jobs"
    async with AsyncClient(transport=ASGITransport(app=auth_app), base_url="http://test") as client:
        editor = {"Authorization": f"Bearer {await sign_in(client)}"}
        agent = await agent_bearer(client, editor)
        direct = await client.post(
            f"/api/v1/projects/{project.id}/anchors/{anchor.id}/replace-with-asset",
            headers={**agent, "If-Match": f'"{project.revision}"'},
            json={"library_asset_id": "unneeded-for-auth-check"},
        )
        assert direct.status_code == 403
        created = await client.post(base, headers=agent, json={"definition": definition})
        assert created.status_code == 201, created.text
        path = f"{base}/{created.json()['id']}"
        assert (await client.post(f"{path}/start", headers=agent)).status_code == 403
        assert (await client.get(path)).json()["status"] == "draft"
        assert (await client.post(f"{path}/start", headers=editor)).json()["status"] == "queued"


async def test_credentials_write_and_revocation(auth_app):
    async with AsyncClient(transport=ASGITransport(app=auth_app), base_url="http://test") as client:
        for username, password in [("leonid@example.com", "wrong"), ("unknown", PASSWORD)]:
            response = await client.post(
                "/api/v1/auth/login", json={"username": username, "password": password}
            )
            assert response.status_code == 401
            assert response.headers["www-authenticate"] == "Bearer"
        token = await sign_in(client)
        headers = {"Authorization": f"Bearer {token}"}
        identity = (await client.get("/api/v1/auth/session", headers=headers)).json()
        assert identity["username"] == "leonid@example.com"
        assert (
            identity["user_id"]
            == (await auth_app.state.auth_service.editor_principal(token)).user_id
        )
        created = await client.post("/api/v1/projects", json={"name": "Shared"}, headers=headers)
        assert created.status_code == 201
        project_id = created.json()["id"]
        # All shared content remains visible anonymously.
        for url in [
            "/api/v1/projects",
            f"/api/v1/projects/{project_id}",
            f"/api/v1/projects/{project_id}/anchors",
            f"/api/v1/projects/{project_id}/chat/messages",
            f"/api/v1/projects/{project_id}/trajectory/compiled",
            "/api/v1/library",
            "/api/v1/profile/settings",
        ]:
            assert (await client.get(url)).status_code == 200
        patch = {"webgpu_tile_renderer": False, "show_grid": False, "gaussian_dpr": "system"}
        assert (
            await client.patch("/api/v1/profile/settings", json=patch, headers=headers)
        ).json() == patch
        assert (await client.get("/api/v1/profile/settings")).json() == patch
        assert (await client.post("/api/v1/auth/logout", headers=headers)).status_code == 204
        assert (
            await client.post("/api/v1/projects", json={"name": "Denied"}, headers=headers)
        ).status_code == 401
        assert (await client.get("/api/v1/auth/session", headers=headers)).status_code == 401
        assert len((await client.get("/api/v1/projects")).json()) == 1


async def test_every_write_route_authenticates_before_validation(auth_app):
    async with AsyncClient(transport=ASGITransport(app=auth_app), base_url="http://test") as client:
        count = 0
        routers = [
            ("/api/v1", module.router, require_client)
            for module in (
                library,
                profile,
                scene_objects,
                library_routes,
                jobs,
                chat_attachments,
            )
        ]
        # FastAPI can retain nested router entries instead of flattening them.
        # Use the same leaf-router list that composes the public resource API.
        routers += [("/api/v1", router, require_client) for router in resources.RESOURCE_ROUTERS]
        routers += [("/api/v1", auth.router, require_editor)] + [
            ("", module.router, require_editor)
            for module in (projects, anchors, scene_points, trajectory, timelines)
        ]
        routes = [
            (prefix, route, dependency)
            for prefix, router, dependency in routers
            for route in router.routes
        ]
        for prefix, route, dependency in routes:
            if not isinstance(route, APIRoute) or route.path in {
                "/auth/login",
                "/auth/verify",
                "/auth/resend",
                "/auth/authentik/start",
            }:
                continue
            if route.path == "/profile/editor-settings":
                dependency = require_editor  # Personal settings never accept an agent key.
            for method in route.methods & {"POST", "PUT", "PATCH", "DELETE"}:
                assert any(dep.call is dependency for dep in route.dependant.dependencies), (
                    route.path
                )
                path = prefix + route.path
                for parameter in route.param_convertors:
                    path = path.replace("{" + parameter + "}", "missing")
                # Missing bodies, revisions, projects and files must not bypass auth.
                response = await client.request(method, path)
                assert response.status_code == 401, (method, path, response.text)
                count += 1
        assert count > 60  # canonical and legacy routes, local upload, chat and profile


async def test_invalid_expired_and_wrong_algorithm_tokens_are_rejected(auth_app):
    async with AsyncClient(transport=ASGITransport(app=auth_app), base_url="http://test") as client:
        token = await sign_in(client)
        claims = jwt.decode(token, SECRET, algorithms=["HS256"], audience="camera-path-api")
        expired = {**claims, "exp": int(time.time()) - 1}
        future = {**claims, "iat": int(time.time()) + 300}
        no_exp = {key: value for key, value in claims.items() if key != "exp"}
        tokens = [
            "garbage",
            token + "tampered",
            jwt.encode(claims, "other-key" * 4, algorithm="HS256"),
            jwt.encode(expired, SECRET, algorithm="HS256"),
            jwt.encode(future, SECRET, algorithm="HS256"),
            jwt.encode(no_exp, SECRET, algorithm="HS256"),
            jwt.encode(claims, SECRET * 2, algorithm="HS384"),
        ]
        for invalid in tokens:
            response = await client.post(
                "/api/v1/projects",
                json={"name": "Denied"},
                headers={"Authorization": f"Bearer {invalid}"},
            )
            assert response.status_code == 401
        # Removing the editor revokes sessions issued with its old credentials.
        await auth_app.state.auth_service.delete_editor("leonid@example.com")
        assert (
            await client.get("/api/v1/auth/session", headers={"Authorization": f"Bearer {token}"})
        ).status_code == 401


async def test_login_throttling_and_unconfigured_secret(auth_app, monkeypatch):
    # All attempts in this test must use the same fixed-minute rate-limit bucket.
    auth_service = auth_app.state.auth_service
    now = auth_service.now()
    monkeypatch.setattr(auth_service, "now", lambda: now)
    async with AsyncClient(transport=ASGITransport(app=auth_app), base_url="http://test") as client:
        for _ in range(10):
            assert (
                await client.post(
                    "/api/v1/auth/login",
                    json={"username": "leonid@example.com", "password": "wrong"},
                )
            ).status_code == 401
        limited = await client.post(
            "/api/v1/auth/login", json={"username": "leonid@example.com", "password": PASSWORD}
        )
        assert limited.status_code == 429
        assert limited.headers["retry-after"] == "60"
        auth_app.state.auth_service.secret = None
        assert (
            await client.post(
                "/api/v1/auth/login", json={"username": "leonid@example.com", "password": PASSWORD}
            )
        ).status_code == 503
        assert (await client.get("/api/v1/projects")).status_code == 200
