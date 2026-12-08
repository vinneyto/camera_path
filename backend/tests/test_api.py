import pytest
from conftest import create_editor_app as create_app
from httpx import ASGITransport, AsyncClient

from camera_path.config import Settings
from camera_path.models import CameraOrientation, ChatHistoryMessage, ChatResult, ProjectCreate
from camera_path.repositories import ProjectRepository


@pytest.fixture
def app(tmp_path):
    database_url = f"sqlite+aiosqlite:///{tmp_path / 'api.sqlite3'}"
    settings = Settings(_env_file=None, database_url=database_url)
    return create_app(settings, ProjectRepository(database_url))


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


async def test_chat_requires_api_key(app) -> None:
    app.state.trajectory_agent.api_key = None
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        project = (await client.post("/projects", json={})).json()
        response = await client.post(
            f"/projects/{project['id']}/chat/messages",
            json={"id": "message-1", "message": "Create a path"},
        )
        assert response.status_code == 503
        assert "OPENAI_API_KEY" in response.json()["detail"]
        persisted = (await client.get(f"/projects/{project['id']}")).json()
        assert persisted["chat_history"] == [
            {
                "id": "message-1",
                "role": "user",
                "content": "Create a path",
                "selected_object": None,
                "attachments": [],
            }
        ]


async def test_saving_user_message_is_idempotent(app) -> None:
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        project = (await client.post("/projects", json={})).json()
        payload = {"id": "message-1", "message": "Create a path"}

        first = await client.post(f"/projects/{project['id']}/chat/user-messages", json=payload)
        second = await client.post(f"/projects/{project['id']}/chat/user-messages", json=payload)

        assert first.status_code == 200
        assert second.status_code == 200
        assert first.json()["revision"] == 1
        assert second.json()["revision"] == 1
        assert second.json()["chat_history"] == [
            {
                "id": "message-1",
                "role": "user",
                "content": "Create a path",
                "selected_object": None,
                "attachments": [],
            }
        ]

        conflict = await client.post(
            f"/projects/{project['id']}/chat/user-messages",
            json={"id": "message-1", "message": "Different content"},
        )
        assert conflict.status_code == 409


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
        await app.state.project_repository.commit(draft, draft.revision)
        cleared_chat = await client.delete(f"/projects/{project_id}/chat")
        assert cleared_chat.status_code == 200
        assert cleared_chat.json()["chat_history"] == []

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


async def test_chat_stream_uses_sse_delta_and_result_events(app) -> None:
    project = await app.state.project_service.create_project(ProjectCreate(name="Streaming"))
    result = ChatResult(
        answer="hello",
        project=project,
        compiled=app.state.trajectory_service.compile_draft(project),
    )

    class FakeAgent:
        def ensure_available(self) -> None:
            pass

        async def handle_stream(
            self,
            project_id: str,
            message: str,
            message_id: str,
            selected_object_id=None,
            attachment_ids=None,
            request=None,
        ):
            assert project_id == project.id
            assert message == "Say hello"
            assert message_id == "message-1"
            yield {"type": "delta", "text": "hel"}
            yield {"type": "delta", "text": "lo"}
            yield {"type": "result", "result": result}

    app.state.trajectory_agent = FakeAgent()
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.post(
            f"/projects/{project.id}/chat/messages/stream",
            json={"id": "message-1", "message": "Say hello"},
        )

    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/event-stream")
    assert 'event: delta\ndata: {"text": "hel"}' in response.text
    assert "event: result\n" in response.text
