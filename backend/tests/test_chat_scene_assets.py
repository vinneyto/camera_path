"""Real persistence and generation contracts; no provider token or external requests."""

import base64
import io
import json
from types import SimpleNamespace

import pytest
from conftest import create_editor_app
from fastapi import HTTPException, Request
from httpx import ASGITransport, AsyncClient
from PIL import Image

from camera_path.agent.command_executor import CommandAccess
from camera_path.agent.command_registry import CommandCaller
from camera_path.config import Settings
from camera_path.models import Anchor
from camera_path.services.anchor_asset_fit import fit_asset_to_anchor
from camera_path.services.library_metadata import BoundingBox
from camera_path.services.scene_transforms import transformed_offset


@pytest.fixture
async def scene(tmp_path):
    app = create_editor_app(
        Settings(
            _env_file=None,
            database_url=f"sqlite+aiosqlite:///{tmp_path / 'db.sqlite3'}",
            library_directory=tmp_path / "library",
        )
    )
    await app.state.project_repository.initialize()
    app.state.job_service.generation_enabled = True
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        project = (await client.post("/projects", json={})).json()
        project = (
            await client.post(
                f"/projects/{project['id']}/anchors",
                json={"label": "A", "surface_position": [3, 0, 4], "lift": 2},
            )
        ).json()
        request = Request(
            {
                "type": "http",
                "app": app,
                "router": app.router,
                "scheme": "http",
                "server": ("test", 80),
                "path": "/",
                "root_path": "",
                "headers": [],
            }
        )
        yield app, client, project, request
    await app.state.project_repository.close()


async def attach(scene, *, name="chair.png", raw=None):
    _, client, project, _ = scene
    if raw is None:
        image = io.BytesIO()
        Image.new("RGB", (4, 5), "red").save(image, format="PNG")
        raw = image.getvalue()
    url = f"/api/v1/projects/{project['id']}/chat/attachments"
    upload = await client.post(
        url, json={"name": name, "format": name.rsplit(".", 1)[1], "size_bytes": len(raw)}
    )
    assert upload.status_code == 201, upload.text
    pending = upload.json()
    assert (await client.put(pending["upload_url"], content=raw)).status_code == 204
    ready = await client.post(f"{url}/{pending['id']}/complete")
    assert ready.status_code == 200, ready.text
    return ready.json(), raw


@pytest.mark.parametrize("quota", ["count", "bytes"])
async def test_upload_quota_counts_only_unfinished_chat_attachments(scene, monkeypatch, quota):
    app, client, project, _ = scene
    image = io.BytesIO()
    Image.new("RGB", (4, 5), "red").save(image, format="PNG")
    raw = image.getvalue()
    if quota == "count":
        monkeypatch.setattr("camera_path.services.library.MAX_PENDING_UPLOADS", 1)
    else:
        monkeypatch.setattr("camera_path.services.library.MAX_PENDING_UPLOAD_BYTES", len(raw))
    attachments = f"/api/v1/projects/{project['id']}/chat/attachments"
    library = "/api/v1/library/uploads"
    data = {"name": "photo.png", "format": "png", "size_bytes": len(raw)}

    pending = await client.post(attachments, json=data)
    assert pending.status_code == 201, pending.text
    assert (await client.post(attachments, json=data)).status_code == 429
    assert (await client.post(library, json=data)).status_code == 429
    upload = pending.json()
    assert (await client.put(upload["upload_url"], content=raw)).status_code == 204
    completed = await client.post(f"{attachments}/{upload['id']}/complete")
    assert completed.status_code == 200
    assert (await client.get(completed.json()["url"])).content == raw
    assert await app.state.library_service.repository.list_ready() == []

    await attach(scene, raw=raw)
    assert (await client.post(library, json=data)).status_code == 201


async def test_staged_image_selection_and_message_retry(scene):
    app, client, project, _ = scene
    image, raw = await attach(scene)
    anchor_id = next(iter(project["anchors"]))
    url = f"/api/v1/projects/{project['id']}/chat/user-messages"
    payload = {
        "id": "m1",
        "message": "replace it",
        "selected_object_id": f"anchor:{anchor_id}",
        "attachment_ids": [image["id"]],
    }
    saved = await client.post(url, json=payload, headers={"If-Match": f'"{project["revision"]}"'})
    assert saved.status_code == 201, saved.text
    assert saved.json()["selected_object"]["name"] == "A"
    assert saved.json()["attachments"][0]["name"] == "chair.png"
    current = await app.state.project_repository.get(project["id"])
    retry = await client.post(url, json=payload, headers={"If-Match": f'"{current.revision}"'})
    assert retry.status_code == 201
    assert await app.state.library_service.repository.list_ready() == []
    assert (await client.get(image["url"])).content == raw
    conflict = await client.post(
        url,
        json={**payload, "selected_object_id": None},
        headers={"If-Match": f'"{current.revision}"'},
    )
    assert conflict.status_code == 409
    other = (await client.post("/projects", json={})).json()
    assert (
        await client.get(f"/api/v1/projects/{other['id']}/chat/attachments/{image['id']}/content")
    ).status_code == 404


@pytest.mark.parametrize("multi_picture_jpeg", [False, True], ids=["png", "jpeg-with-aux"])
async def test_attachment_publication_and_agent_context_without_provider(
    scene, monkeypatch, multi_picture_jpeg
):
    app, client, project, request = scene
    if multi_picture_jpeg:
        jpeg = io.BytesIO()
        exif = Image.Exif()
        exif[274] = 6  # Rotate the main image 90 degrees clockwise.
        Image.new("RGB", (4, 5), "red").save(
            jpeg,
            format="MPO",
            save_all=True,
            exif=exif,
            append_images=[Image.new("L", (2, 3)), Image.new("L", (1, 2))],
        )
        image, raw = await attach(scene, name="photo.jpeg", raw=jpeg.getvalue())
    else:
        image, raw = await attach(scene)
    anchor_id = next(iter(project["anchors"]))
    calls = []

    class Responses:
        async def create(self, **kwargs):
            calls.append(kwargs)
            if len(calls) == 1:
                return SimpleNamespace(
                    output=[
                        SimpleNamespace(
                            type="function_call",
                            name="create_library_asset",
                            arguments=json.dumps({"attachment_id": image["id"]}),
                            call_id="call1",
                        )
                    ],
                    output_text="",
                )
            return SimpleNamespace(output=[], output_text="Image published")

    monkeypatch.setattr(
        "camera_path.agent.trajectory_agent.AsyncOpenAI",
        lambda **_: SimpleNamespace(responses=Responses()),
    )
    agent = app.state.trajectory_agent
    agent.api_key = "fake-only-no-network"
    result = await agent.handle(
        project["id"], "save this image", "m1", f"anchor:{anchor_id}", [image["id"]], request
    )
    assert result.answer == "Image published"
    reference = calls[0]["input"][0]["content"][1]
    assert reference["type"] == "input_image"
    if multi_picture_jpeg:
        mime, data = reference["image_url"].split(",", 1)
        assert mime == "data:image/jpeg;base64"
        with Image.open(io.BytesIO(base64.b64decode(data))) as sent:
            assert sent.format == "JPEG" and sent.size == (5, 4)
    assert (await client.get(image["url"])).content == raw
    assert "anchor:" + anchor_id in calls[0]["input"][0]["content"][0]["text"]
    assert len(await app.state.library_service.repository.list_ready()) == 1
    draft = await app.state.project_repository.get(project["id"])
    tools = agent.scene_tools
    first = await tools.execute(
        draft, "m1", "create_library_asset", {"attachment_id": image["id"]}, request
    )
    assert first["id"] == image["id"]
    asset = (await client.get(f"/api/v1/library/{first['id']}")).json()
    assert (await client.get(asset["download_url"])).content == raw
    assert len(await app.state.library_service.repository.list_ready()) == 1


async def test_chat_pass_job_is_linked_and_idempotent(scene):
    app, client, project, request = scene
    project_id = project["id"]
    draft = await app.state.chat_service.save_user_message(project_id, "m1", "Generate a chair")
    tools = app.state.trajectory_agent.scene_tools
    definition = {
        "passes": [
            {"id": "image", "type": "generate_image", "input": {"prompt": "Chair"}},
            {"id": "model", "type": "generate_3dgs", "input": {"image": {"$ref": "image.image"}}},
            {
                "id": "place",
                "type": "replace_anchor_with_asset",
                "input": {
                    "project_id": project_id,
                    "anchor_id": next(iter(project["anchors"])),
                    "asset": {"$ref": "model.model"},
                },
            },
        ]
    }
    args = {"name": "Chair", "definition": definition, "start": False}
    with pytest.raises(HTTPException) as denied:
        await tools.execute(
            draft, "m1", "submit_job", {**args, "start": True}, request, allow_destructive=False
        )
    assert denied.value.status_code == 403
    job = await tools.execute(draft, "m1", "submit_job", args, request, allow_destructive=False)
    assert job["status"] == "draft"
    assert await tools.execute(draft, "m1", "submit_job", args, request) == job
    assert len((await client.get("/api/v1/jobs")).json()) == 1
    others = (await client.post("/projects", json={})).json()
    other_draft = await app.state.project_repository.get(others["id"])
    with pytest.raises(ValueError, match="current project"):
        await tools.execute(other_draft, "m1", "submit_job", args, request)
    with pytest.raises(ValueError, match="not linked"):
        await tools.execute(other_draft, "m1", "start_chat_job", {"job_id": job["id"]}, request)

    draft = await app.state.project_repository.get(project_id)
    assert draft.chat_history[0].job_ids == [job["id"]]
    with pytest.raises(HTTPException) as denied:
        await tools.execute(
            draft, "m1", "start_chat_job", {"job_id": job["id"]}, request, allow_destructive=False
        )
    assert denied.value.status_code == 403
    assert (await tools.execute(draft, "m1", "start_chat_job", {"job_id": job["id"]}, request))[
        "status"
    ] == "queued"
    await app.state.chat_service.clear_chat(project_id)
    assert (await client.get(f"/api/v1/jobs/{job['id']}")).json()["status"] == "queued"
    assert (await client.get(f"/api/v1/projects/{project_id}/chat/messages")).json() == []


@pytest.mark.parametrize("normal", [(0, 1, 0), (1, 0, 0), (0, -1, 0)])
def test_fit_rotated_bbox_bottom_and_top_align_to_anchor(normal):
    anchor = Anchor(
        label="A",
        surface_position=(3, 4, 5),
        surface_normal=normal,
        lift_axis="surface_normal",
        lift=6,
    )
    bbox = BoundingBox(min=(-2, -1, -3), max=(2, 2, 1))
    transform = fit_asset_to_anchor(anchor, bbox, (180, 0, 0))
    import itertools

    world = [
        tuple(transform.position[i] + p[i] for i in range(3))
        for p in [
            transformed_offset(transform.quaternion, transform.scale, corner)
            for corner in itertools.product(*zip(bbox.min, bbox.max, strict=True))
        ]
    ]
    heights = [
        sum((p[i] - anchor.surface_position[i]) * normal[i] for i in range(3)) for p in world
    ]
    assert min(heights) == pytest.approx(0)
    assert max(heights) == pytest.approx(6)


async def test_chat_only_finish_preserves_background_scene_change(scene):
    app, _, project, _ = scene
    draft = await app.state.chat_service.save_user_message(project["id"], "reply", "generate")
    baseline = draft.model_copy(deep=True)
    anchor_id = next(iter(draft.anchors))
    await app.state.anchor_service.delete_anchor(project["id"], anchor_id)
    result = await app.state.trajectory_agent._finish(draft, draft.revision, "Queued", baseline)
    assert anchor_id not in result.project.anchors
    assert result.project.chat_history[-1].content == "Queued"


async def test_semantic_edits_are_not_rebased_over_concurrent_scene_change(scene):
    from camera_path.repositories import RevisionConflictError

    app, _, project, _ = scene
    draft = await app.state.chat_service.save_user_message(project["id"], "reply", "edit")
    baseline = draft.model_copy(deep=True)
    draft.motion_profile.default_speed = 3
    await app.state.anchor_service.delete_anchor(project["id"], next(iter(draft.anchors)))
    with pytest.raises(RevisionConflictError):
        await app.state.trajectory_agent._finish(draft, draft.revision, "Done", baseline)
    current = await app.state.project_repository.get(project["id"])
    assert not current.anchors and current.motion_profile.default_speed == 1


async def test_invalid_scene_tool_arguments_do_not_discard_pending_trajectory_edit(scene):
    app, _, project, request = scene
    draft = await app.state.chat_service.save_user_message(project["id"], "reply", "edit")
    draft.motion_profile.default_speed = 3
    candidate, revision, output = await app.state.command_executor.execute_chat(
        CommandAccess(CommandCaller.CHAT, draft.id, can_write=True),
        draft,
        draft.revision,
        "create_library_asset",
        '{"unknown":1}',
        message_id="reply",
        request=request,
    )
    assert output["status"] == "error"
    assert revision == draft.revision and candidate.motion_profile.default_speed == 3


@pytest.mark.parametrize(
    "bbox,lift",
    [
        (None, 1),
        ({"min": [0, 0, 0], "max": [1, 0, 1]}, 1),
        ({"min": [0, 0, 0], "max": [1, 1, 1]}, 0),
    ],
)
def test_fit_rejects_missing_or_degenerate_geometry(bbox, lift):
    anchor = Anchor(label="A", surface_position=(0, 0, 0), lift=lift)
    with pytest.raises(ValueError):
        fit_asset_to_anchor(anchor, BoundingBox(**bbox) if bbox else None, (0, 0, 0))


async def test_agent_creates_moves_and_deletes_primitives_without_library_or_provider(scene):
    app, client, project, request = scene
    tools = app.state.trajectory_agent.scene_tools
    for index, kind in enumerate(("cube", "sphere", "cone"), start=1):
        draft = await app.state.project_repository.get(project["id"])
        obj = await tools.execute(
            draft,
            "primitives",
            "create_scene_primitive",
            {
                "type": kind,
                "color": "#336699",
                "parent_id": None,
                "position": [index, 0, 0],
                "quaternion": [0, 0, 0, 1],
                "scale": [2, 1, 3],
            },
            request,
        )
        assert obj["name"] == f"{kind.capitalize()} {index:02d}"
        assert json.loads(obj["primitive"]) == {"type": kind, "color": "#336699"}
        assert obj["library_asset_id"] is None
    state = await tools.state(project["id"])
    assert [item["primitive"]["type"] for item in state] == ["cube", "sphere", "cone"]
    assert await app.state.library_service.repository.list_ready() == []
    draft = await app.state.project_repository.get(project["id"])
    moved = await tools.execute(
        draft,
        "primitives",
        "update_scene_object",
        {
            "id": obj["id"],
            "position": [8, 9, 10],
            "quaternion": None,
            "scale": None,
        },
        request,
    )
    assert moved["position"] == [8, 9, 10]
    draft = await app.state.project_repository.get(project["id"])
    await tools.execute(draft, "primitives", "delete_scene_object", {"id": obj["id"]}, request)
    response = await client.get(f"/api/v1/projects/{project['id']}/scene-objects")
    assert len(response.json()) == 2
