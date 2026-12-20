import json
import subprocess
import sys
from collections.abc import AsyncIterator
from uuid import uuid4

import pytest
from conftest import create_editor_app as create_app
from fastapi import Request
from httpx import ASGITransport, AsyncClient
from test_auth import auth_app as auth_app
from test_auth import sign_in

from camera_path.chat_agent import ChatAgent, ChatEvent
from camera_path.config import Settings
from camera_path.models import (
    CameraOrientation,
    ChatHistoryMessage,
    ChatResponse,
    ChatResult,
    ProjectCreate,
)
from camera_path.repositories import ProjectRepository
from camera_path.routers.auth import require_client
from camera_path.routers.dependencies import get_agent


@pytest.fixture
def app(tmp_path):
    database_url = f"sqlite+aiosqlite:///{tmp_path / 'api.sqlite3'}"
    settings = Settings(_env_file=None, database_url=database_url)
    return create_app(settings, ProjectRepository(database_url))


@pytest.mark.parametrize("mode", ["add_message", "start_fixing_now"])
async def test_comment_thread_creation_rejects_old_mode(auth_app, mode):
    async with AsyncClient(transport=ASGITransport(app=auth_app), base_url="http://test") as client:
        editor = {"Authorization": f"Bearer {await sign_in(client)}"}
        project = await client.post(
            "/api/v1/projects", headers=editor, json={"name": "Pin validation"}
        )
        assert project.status_code == 201
        path = f"/api/v1/projects/{project.json()['id']}/comment-pins"
        headers = {"If-Match": project.headers["etag"]}
        payload = {
            "position": [0, 0, 0],
            "text": "Must not be saved",
            "client_message_id": str(uuid4()),
            "mode": mode,
        }
        anonymous = await client.post(path + "/thread", headers=headers, json=payload)
        assert anonymous.status_code == 401

        response = await client.post(path + "/thread", headers={**editor, **headers}, json=payload)
        assert response.status_code == 422
        fields = response.json()["field_errors"]
        assert [(field["location"], field["type"]) for field in fields] == [
            (["body", "mode"], "extra_forbidden")
        ]
        pins = await client.get(path)
        assert pins.headers["etag"] == project.headers["etag"]
        assert pins.json() == []


async def test_internal_comment_namespace_is_not_routed(app):
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        path = "/api/v1/internal/comment-fixes/projects/unused"
        assert (await client.get(path + "/requests")).status_code == 404
        assert (await client.post(path + "/requests/unused/claim")).status_code == 404


async def test_upload_staging_quota_rolls_back_rejected_reservation(app, monkeypatch):
    monkeypatch.setattr("camera_path.services.library.MAX_PENDING_UPLOADS", 1)
    await app.state.project_repository.initialize()
    data = {"name": "Pending fixture", "format": "ply", "size_bytes": 128}
    path = "/api/v1/library/uploads"
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        first = await client.post(path, json=data)
        assert first.status_code == 201
        assert (await client.post(path, json=data)).status_code == 429
        assert (await client.delete(f"/api/v1/library/{first.json()['id']}")).status_code == 204
        assert (await client.post(path, json=data)).status_code == 201


async def test_frontend_origin_is_allowed(app) -> None:
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.options(
            "/projects",
            headers={
                "Origin": "http://localhost:3000",
                "Access-Control-Request-Method": "GET",
            },
        )

    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == "http://localhost:3000"


async def test_depth_of_field_timeline_is_persisted(app) -> None:
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        project = (await client.post("/projects", json={"name": "DoF"})).json()

        response = await client.post(
            f"/projects/{project['id']}/camera/depth-of-field/keyframes",
            json={"path_position": 0.25, "focus": {"kind": "center_weighted_9"}},
        )

        assert response.status_code == 200
        keys = response.json()["camera_track"]["depth_of_field_keyframes"]
        keyframe_id = next(iter(keys))
        assert keys[keyframe_id]["focus"] == {"kind": "center_weighted_9"}
        assert keys[keyframe_id]["focus_range_scale"] == 0.25
        assert keys[keyframe_id]["bokeh_scale"] == 6
        point_project = (
            await client.post(
                f"/projects/{project['id']}/scene-points",
                json={"label": "Subject", "position": [1, 2, 3]},
            )
        ).json()
        point_id = next(iter(point_project["scene_points"]))
        updated = await client.patch(
            f"/projects/{project['id']}/camera/depth-of-field/keyframes/{keyframe_id}",
            json={
                "path_position": 0.5,
                "focus": {"kind": "scene_point", "scene_point_id": point_id},
                "focus_range_scale": 0.1,
                "bokeh_scale": 12,
            },
        )
        assert updated.status_code == 200
        keys = updated.json()["camera_track"]["depth_of_field_keyframes"]
        compiled = (await client.get(f"/projects/{project['id']}/trajectory/compiled")).json()
        assert compiled["camera_track"]["depth_of_field_keyframes"][0]["focus"] == {
            "kind": "scene_point",
            "scene_point_id": point_id,
            "position": [1.0, 2.0, 3.0],
        }
        assert compiled["camera_track"]["depth_of_field_keyframes"][0]["focus_range_scale"] == 0.1
        assert compiled["camera_track"]["depth_of_field_keyframes"][0]["bokeh_scale"] == 12
        reloaded = (await client.get(f"/projects/{project['id']}")).json()
        assert reloaded["camera_track"]["depth_of_field_keyframes"] == keys

        disabled = await client.delete(
            f"/projects/{project['id']}/camera/depth-of-field/keyframes/{keyframe_id}"
        )
        assert disabled.status_code == 200
        assert disabled.json()["camera_track"]["depth_of_field_keyframes"] == {}


async def test_project_edit_compile_and_history_is_out_of_scope(app) -> None:
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.post("/projects", json={"name": "Demo"})
        assert response.status_code == 201
        project = response.json()

        anchor_ids = []
        for label, position in [("A", [0, 0, 0]), ("B", [1, 1, 0]), ("C", [2, 0, 0])]:
            response = await client.post(
                f"/projects/{project['id']}/anchors",
                json={"label": label, "surface_position": position},
            )
            assert response.status_code == 200
            anchor_ids.append(
                next(
                    item
                    for item, value in response.json()["anchors"].items()
                    if value["label"] == label
                )
            )

        response = await client.post(
            f"/projects/{project['id']}/segments/spline",
            json={"anchor_ids": anchor_ids, "tension": 0.0},
        )
        assert response.status_code == 200
        assert len(response.json()["segments"]) == 1

        response = await client.get(f"/projects/{project['id']}/trajectory/compiled")
        assert response.status_code == 200
        assert len(response.json()["position_segments"]) >= 2

        response = await client.post(f"/projects/{project['id']}/undo")
        assert response.status_code == 404

        response = await client.post(f"/projects/{project['id']}/redo")
        assert response.status_code == 404

        projects = (await client.get("/projects")).json()
        assert any(item["id"] == project["id"] for item in projects)


async def test_missing_anchor_is_rejected(app) -> None:
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        project = (await client.post("/projects", json={})).json()
        response = await client.post(
            f"/projects/{project['id']}/segments/spline",
            json={"anchor_ids": ["missing-a", "missing-b"]},
        )
        assert response.status_code == 422


async def test_anchor_can_be_lifted_after_creation(app) -> None:
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        project = (await client.post("/projects", json={})).json()
        project = (
            await client.post(
                f"/projects/{project['id']}/anchors",
                json={"label": "A", "surface_position": [1, 2, 3]},
            )
        ).json()
        anchor_id = next(iter(project["anchors"]))

        response = await client.patch(
            f"/projects/{project['id']}/anchors/{anchor_id}", json={"lift": 4}
        )

        assert response.status_code == 200
        assert response.json()["anchors"][anchor_id]["surface_position"] == [1.0, 2.0, 3.0]
        assert response.json()["anchors"][anchor_id]["lift"] == 4.0


@pytest.mark.parametrize("suffix", ["", "/stream"])
async def test_chat_requires_api_key_and_saves_user_message(app, suffix) -> None:
    app.state.trajectory_agent.api_key = None
    project = await app.state.project_service.create_project(ProjectCreate())
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.post(
            f"/api/v1/projects/{project.id}/chat/messages{suffix}",
            json={"id": "message-1", "message": "Create a path"},
            headers={"If-Match": f'"{project.revision}"'},
        )

    assert response.status_code == 503
    assert response.json() == {
        "code": "agent_unavailable",
        "detail": "OPENAI_API_KEY is not configured",
    }
    saved = await app.state.project_repository.get(project.id)
    assert saved.chat_history == [
        ChatHistoryMessage(id="message-1", role="user", content="Create a path")
    ]


async def test_saving_user_message_is_idempotent(app) -> None:
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        project = await client.post("/api/v1/projects", json={})
        project_path = f"/api/v1/projects/{project.json()['id']}"
        path = f"{project_path}/chat/user-messages"
        payload = {"id": "message-1", "message": "Create a path"}

        first = await client.post(path, json=payload, headers={"If-Match": project.headers["etag"]})
        assert first.status_code == 201
        revision = first.headers["etag"]
        second = await client.post(path, json=payload, headers={"If-Match": revision})

        assert second.status_code == 201
        assert revision == second.headers["etag"] == '"1"'
        assert second.json() == first.json()
        history = await client.get(f"{project_path}/chat/messages")
        assert history.json() == [first.json()]

        conflict = await client.post(
            path,
            json={"id": "message-1", "message": "Different content"},
            headers={"If-Match": revision},
        )
        assert conflict.status_code == 409


@pytest.mark.parametrize(
    ("method", "suffix"),
    [
        ("DELETE", ""),
        ("GET", "/messages"),
        ("POST", "/messages"),
        ("POST", "/messages/stream"),
        ("POST", "/user-messages"),
    ],
)
async def test_unversioned_chat_routes_are_gone(app, method, suffix) -> None:
    project = await app.state.project_service.create_project(ProjectCreate())
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.request(method, f"/projects/{project.id}/chat{suffix}")
    assert response.status_code == 404


async def test_client_can_edit_speed_and_camera_graphs(app) -> None:
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        project = (await client.post("/projects", json={"name": "Controls"})).json()
        project_id = project["id"]

        point_response = await client.post(
            f"/projects/{project_id}/scene-points",
            json={"label": "Subject", "position": [4, 5, 6]},
        )
        assert point_response.status_code == 200
        point_id = next(iter(point_response.json()["scene_points"]))

        speed_response = await client.post(
            f"/projects/{project_id}/motion/keyframes",
            json={
                "path_position": 0.4,
                "speed": 0.25,
                "interpolation_to_next": "smoothstep",
            },
        )
        assert speed_response.status_code == 200
        speed_id = next(iter(speed_response.json()["motion_profile"]["keyframes"]))

        camera_response = await client.post(
            f"/projects/{project_id}/camera/keyframes",
            json={
                "path_position": 0.5,
                "aim": {"kind": "look_at_point", "scene_point_id": point_id},
                "interpolation_to_next": "linear",
            },
        )
        assert camera_response.status_code == 200
        camera_id = next(
            keyframe_id
            for keyframe_id, keyframe in camera_response.json()["camera_track"]["keyframes"].items()
            if keyframe["path_position"] == 0.5
        )

        compiled = (await client.get(f"/projects/{project_id}/trajectory/compiled")).json()
        assert compiled["motion_profile"]["keyframes"][0]["speed"] == 0.25
        assert compiled["camera_track"]["keyframes"][0]["aim"]["position"] == [4.0, 5.0, 6.0]

        assert (
            await client.delete(f"/projects/{project_id}/scene-points/{point_id}")
        ).status_code == 409
        assert (
            await client.delete(
                f"/projects/{project_id}/scene-points/{point_id}", params={"cascade": True}
            )
        ).status_code == 200
        project = (
            await client.delete(f"/projects/{project_id}/motion/keyframes/{speed_id}")
        ).json()
        assert project["motion_profile"]["keyframes"] == {}
        assert camera_id not in project["camera_track"]["keyframes"]


async def test_duplicate_graph_positions_are_rejected(app) -> None:
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        project = (await client.post("/projects", json={})).json()
        url = f"/projects/{project['id']}/motion/keyframes"
        payload = {"path_position": 0.5, "speed": 1.0}
        assert (await client.post(url, json=payload)).status_code == 200
        assert (await client.post(url, json=payload)).status_code == 422


async def test_client_can_crud_camera_orientation_track(app) -> None:
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        project = (await client.post("/projects", json={})).json()
        project_id = project["id"]

        default_response = await client.patch(
            f"/projects/{project_id}/camera/orientation",
            json={"yaw_deg": 10, "pitch_deg": -5, "roll_deg": 360},
        )
        assert default_response.status_code == 200
        assert default_response.json()["camera_track"]["default_orientation"] == {
            "yaw_deg": 10.0,
            "pitch_deg": -5.0,
            "roll_deg": 360.0,
        }

        created = await client.post(
            f"/projects/{project_id}/camera/orientation/keyframes",
            json={
                "path_position": 0.75,
                "orientation": {"yaw_deg": 45, "pitch_deg": 2, "roll_deg": 3},
                "interpolation_to_next": "linear",
            },
        )
        assert created.status_code == 200
        keyframe_id = next(iter(created.json()["camera_track"]["orientation_keyframes"]))

        updated = await client.patch(
            f"/projects/{project_id}/camera/orientation/keyframes/{keyframe_id}",
            json={
                "path_position": 0.25,
                "orientation": {"yaw_deg": 360, "pitch_deg": 4, "roll_deg": -8},
                "interpolation_to_next": "hold",
            },
        )
        item = updated.json()["camera_track"]["orientation_keyframes"][keyframe_id]
        assert item["path_position"] == 0.25
        assert item["orientation"]["yaw_deg"] == 360.0
        assert item["interpolation_to_next"] == "hold"

        compiled = (await client.get(f"/projects/{project_id}/trajectory/compiled")).json()
        assert compiled["camera_track"]["orientation_keyframes"][0] == item

        deleted = await client.delete(
            f"/projects/{project_id}/camera/orientation/keyframes/{keyframe_id}"
        )
        assert deleted.status_code == 200
        assert deleted.json()["camera_track"]["orientation_keyframes"] == {}


async def test_camera_orientation_validation(app) -> None:
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        project = (await client.post("/projects", json={})).json()
        url = f"/projects/{project['id']}/camera/orientation/keyframes"
        valid = {
            "path_position": 0.5,
            "orientation": {"yaw_deg": 0, "pitch_deg": 0, "roll_deg": 0},
        }
        assert (await client.post(url, json=valid)).status_code == 200
        assert (await client.post(url, json=valid)).status_code == 422
        assert (await client.post(url, json={**valid, "path_position": 1.1})).status_code == 422
        with pytest.raises(ValueError, match="finite number"):
            CameraOrientation(yaw_deg=float("inf"))


async def test_client_can_change_default_speed_and_aim(app) -> None:
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        project = (await client.post("/projects", json={})).json()
        project_id = project["id"]
        point_project = (
            await client.post(
                f"/projects/{project_id}/scene-points",
                json={"label": "Target", "position": [0, 1, 0]},
            )
        ).json()
        point_id = next(iter(point_project["scene_points"]))

        motion = await client.patch(f"/projects/{project_id}/motion", json={"default_speed": 3.0})
        camera = await client.patch(
            f"/projects/{project_id}/camera",
            json={"default_aim": {"kind": "look_at_point", "scene_point_id": point_id}},
        )

        assert motion.status_code == 200
        assert motion.json()["motion_profile"]["default_speed"] == 3.0
        assert camera.status_code == 200
        camera_track = camera.json()["camera_track"]
        assert camera_track["default_aim"] == {
            "kind": "look_at_point",
            "scene_point_id": point_id,
        }
        assert camera_track["keyframes"] == {}

        reloaded = (await client.get(f"/projects/{project_id}")).json()
        assert reloaded["camera_track"]["keyframes"] == camera_track["keyframes"]

        replaced = (
            await client.post(
                f"/projects/{project_id}/camera/keyframes",
                json={
                    "path_position": 0,
                    "aim": {"kind": "follow_path", "direction": "backward"},
                    "interpolation_to_next": "hold",
                },
            )
        ).json()
        replaced_keys = list(replaced["camera_track"]["keyframes"].values())
        assert len(replaced_keys) == 1
        assert replaced_keys[0]["aim"]["direction"] == "backward"
        assert replaced_keys[0]["interpolation_to_next"] == "hold"


async def test_project_lifecycle_endpoints(app) -> None:
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        project = (await client.post("/projects", json={"name": "Before"})).json()
        project_id = project["id"]
        project = (
            await client.post(
                f"/projects/{project_id}/anchors",
                json={"label": "A", "surface_position": [0, 0, 0]},
            )
        ).json()

        renamed = await client.patch(f"/projects/{project_id}", json={"name": "After"})
        assert renamed.status_code == 200
        assert renamed.json()["name"] == "After"

        draft = await app.state.project_service.get_project(project_id)
        draft.chat_history.append(ChatHistoryMessage(role="user", content="Old context"))
        draft = await app.state.project_repository.commit(draft, draft.revision)
        chat_path = f"/api/v1/projects/{project_id}/chat"
        cleared_chat = await client.delete(chat_path, headers={"If-Match": f'"{draft.revision}"'})
        assert cleared_chat.status_code == 204
        assert (await client.get(f"{chat_path}/messages")).json() == []

        reset = await client.post(f"/projects/{project_id}/reset")
        assert reset.status_code == 200
        assert reset.json()["id"] == project_id
        assert reset.json()["name"] == "After"
        assert reset.json()["anchors"] == {}

        deleted = await client.delete(f"/projects/{project_id}")
        assert deleted.status_code == 204
        assert (await client.get(f"/projects/{project_id}")).status_code == 404


async def test_clear_trajectory_preserves_scene_setup(app) -> None:
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        project = (await client.post("/projects", json={})).json()
        project_id = project["id"]
        for label, position in (("A", [0, 0, 0]), ("B", [1, 0, 0])):
            project = (
                await client.post(
                    f"/projects/{project_id}/anchors",
                    json={"label": label, "surface_position": position},
                )
            ).json()
        anchor_ids = list(project["anchors"])
        await client.post(
            f"/projects/{project_id}/segments/spline",
            json={"anchor_ids": anchor_ids},
        )
        await client.patch(
            f"/projects/{project_id}/camera/orientation",
            json={"yaw_deg": 10, "pitch_deg": 20, "roll_deg": 30},
        )
        await client.post(
            f"/projects/{project_id}/camera/orientation/keyframes",
            json={
                "path_position": 0.5,
                "orientation": {"yaw_deg": 45, "pitch_deg": 0, "roll_deg": 0},
            },
        )

        cleared = await client.delete(f"/projects/{project_id}/trajectory")

        assert cleared.status_code == 200
        assert set(cleared.json()["anchors"]) == set(anchor_ids)
        assert cleared.json()["segments"] == []
        assert cleared.json()["motion_profile"]["keyframes"] == {}
        assert cleared.json()["camera_track"]["keyframes"] == {}
        assert cleared.json()["camera_track"]["default_orientation"] == {
            "yaw_deg": 0.0,
            "pitch_deg": 0.0,
            "roll_deg": 0.0,
        }
        assert cleared.json()["camera_track"]["orientation_keyframes"] == {}
        assert cleared.json()["camera_track"]["depth_of_field_keyframes"] == {}


def test_chat_contract_and_routes_can_be_imported_without_model_provider() -> None:
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            "import sys; sys.modules['openai'] = None; "
            "sys.modules['camera_path.agent.trajectory_agent'] = None; "
            "from camera_path.chat_agent import ChatAgent; "
            "from camera_path.routers import resources",
        ],
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert result.returncode == 0, result.stderr


@pytest.mark.parametrize("stream", [False, True])
async def test_chat_accepts_injected_agent_and_preserves_response_format(app, stream):
    project = await app.state.project_service.create_project(ProjectCreate())
    path = f"/api/v1/projects/{project.id}/chat/messages"
    if stream:
        path += "/stream"
    chat_service = app.state.chat_service
    trajectory_service = app.state.trajectory_service

    class FakeAgent:
        def ensure_available(self) -> None:
            pass

        async def handle(
            self,
            project_id: str,
            message: str,
            message_id: str,
            selected_object_id: str | None = None,
            attachment_ids: list[str] | None = None,
            request: Request | None = None,
            *,
            allow_destructive: bool = True,
        ) -> ChatResult:
            assert project_id == project.id
            assert (message_id, message) == ("message-1", "Say hello")
            assert (selected_object_id, attachment_ids) == ("trajectory", [])
            assert request is not None and request.url.path == path
            assert allow_destructive is False
            if stream:
                saved = await app.state.project_repository.get(project_id)
                assert [item.id for item in saved.chat_history] == [message_id]
            draft = await chat_service.save_user_message(
                project_id, message_id, message, selected_object_id, attachment_ids
            )
            draft.chat_history.append(ChatHistoryMessage(role="assistant", content="hello"))
            saved = await trajectory_service.save_agent_draft(draft, draft.revision)
            return ChatResult(
                answer="hello", project=saved, compiled=trajectory_service.compile_draft(saved)
            )

        async def handle_stream(self, *args, **kwargs) -> AsyncIterator[ChatEvent]:
            yield {"type": "delta", "text": "hel"}
            yield {"type": "delta", "text": "lo"}
            yield {"type": "result", "result": await self.handle(*args, **kwargs)}

    agent: ChatAgent = FakeAgent()
    app.dependency_overrides[get_agent] = lambda: agent
    app.dependency_overrides[require_client] = lambda: False
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.post(
            path,
            json={"id": "message-1", "message": "Say hello", "selected_object_id": "trajectory"},
            headers={"If-Match": f'"{project.revision}"'},
        )

    assert response.status_code == 200
    saved = await app.state.project_repository.get(project.id)
    assert [(item.role, item.content) for item in saved.chat_history] == [
        ("user", "Say hello"),
        ("assistant", "hello"),
    ]
    assert saved.chat_history[0].selected_object.scene_object_id == "trajectory"
    expected = ChatResponse(
        answer="hello", compiled=trajectory_service.compile_draft(saved)
    ).model_dump(mode="json")
    if stream:
        assert response.headers["content-type"].startswith("text/event-stream")
        frames = [frame.splitlines() for frame in response.text.strip().split("\n\n")]
        events = [
            (event.removeprefix("event: "), json.loads(data.removeprefix("data: ")))
            for event, data in frames
        ]
        assert events == [
            ("delta", {"text": "hel"}),
            ("delta", {"text": "lo"}),
            ("result", expected),
        ]
    else:
        assert response.headers["etag"] == f'"{saved.revision}"'
        assert response.json() == expected


@pytest.mark.parametrize("stream", [False, True])
async def test_provider_failure_logs_metadata_without_provider_payload(app, caplog, stream):
    from httpx import Request as ProviderRequest
    from httpx import Response as ProviderResponse
    from openai import RateLimitError

    from camera_path.agent.trajectory_agent import _openai_errors

    class FailedAgent:
        def ensure_available(self):
            pass

        async def handle(self, *args, **kwargs):
            with _openai_errors():
                raise RateLimitError(
                    "private-provider-response",
                    body={"code": "rate_limit_exceeded"},
                    response=ProviderResponse(
                        429,
                        request=ProviderRequest(
                            "POST", "https://provider.invalid", content=b"private-provider-request"
                        ),
                        headers={"x-request-id": "req_fixture"},
                    ),
                )

        async def handle_stream(self, *args, **kwargs):
            yield await self.handle(*args, **kwargs)

    project = await app.state.project_service.create_project(ProjectCreate())
    app.dependency_overrides[get_agent] = FailedAgent
    operation, suffix = ("streamChatMessage", "/stream") if stream else ("createChatMessage", "")
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.post(
            f"/api/v1/projects/{project.id}/chat/messages{suffix}",
            json={"id": "failure", "message": "private-user-message"},
            headers={"If-Match": f'"{project.revision}"', "X-Request-ID": "camera-request-fixture"},
        )
    if stream:
        assert response.status_code == 200
        event, data = response.text.strip().splitlines()
        assert event == "event: error"
        assert json.loads(data.removeprefix("data: ")) == {
            "code": "stream_error",
            "detail": "Chat response failed. Please try again.",
        }
    else:
        assert response.status_code == 502
        assert response.json() == {"code": "upstream_error", "detail": "OpenAI request failed"}

    logs = caplog.text
    assert f"operation={operation}" in logs
    assert "request_id=camera-request-fixture" in logs
    assert "provider=openai provider_status=429 provider_code=rate_limit_exceeded" in logs
    assert "provider_request_id=req_fixture" in logs
    assert "private-" not in logs


async def test_unexpected_request_failure_logs_operation_and_type_without_payload(
    app, caplog, monkeypatch
):
    async def fail_list():
        raise RuntimeError("private-runtime-payload")

    monkeypatch.setattr(app.state.job_service, "list", fail_list)
    async with AsyncClient(
        transport=ASGITransport(app=app, raise_app_exceptions=False), base_url="http://test"
    ) as client:
        response = await client.get("/api/v1/jobs", headers={"X-Request-ID": "request-failure"})
    assert response.status_code == 500 and response.text == "Internal Server Error"
    expected = "operation=listJobs status=500 request_id=request-failure error=RuntimeError"
    assert expected in caplog.text
    assert "jobs.py:" in caplog.text and ":list_jobs " in caplog.text
    assert "private-runtime-payload" not in caplog.text


def test_dev_uvicorn_formatter_omits_asgi_exception_payload():
    import logging
    import sys

    from camera_path.request_logging import SafeASGIFormatter

    try:
        raise RuntimeError("private-runtime-payload")
    except RuntimeError:
        record = logging.LogRecord(
            "uvicorn.error",
            logging.ERROR,
            __file__,
            1,
            "Exception in ASGI application\n",
            (),
            sys.exc_info(),
        )
    output = SafeASGIFormatter().format(record)
    assert "RuntimeError" in output
    assert "private-runtime-payload" not in output
