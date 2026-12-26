"""The public project metadata policy also gates every public comment read."""

from base64 import b64encode
from io import BytesIO
from uuid import uuid4

from conftest import create_editor_app
from httpx import ASGITransport, AsyncClient
from PIL import Image

from camera_path.config import Settings
from camera_path.models import ProjectCreate
from camera_path.persistence.records import ProjectRecord
from camera_path.repositories import ProjectRepository
from camera_path.services.auth import EditorPrincipal
from camera_path.services.comment_scene_diffs import ReplaceCommentSceneDiff
from camera_path.services.comment_threads import CommentThreadCreate


async def test_public_media_and_preview_follow_restriction_of_the_project(tmp_path, monkeypatch):
    settings = Settings(
        _env_file=None,
        database_url=f"sqlite+aiosqlite:///{tmp_path / 'fixture.db'}",
        library_directory=tmp_path / "library",
    )
    app = create_editor_app(settings)
    project = await app.state.project_service.create_project(ProjectCreate(name="Synthetic"))
    stream = BytesIO()
    Image.new("RGB", (40, 20)).save(stream, "PNG")
    png = b64encode(stream.getvalue()).decode()
    replay = {
        "version": 1,
        "css_width": 40,
        "css_height": 20,
        "raster_width": 40,
        "raster_height": 20,
        "ndc_depth": "minus_one_to_one",
        "view_matrix": [0] * 16,
        "projection_matrix": [0] * 16,
        "strokes": [],
        "png_base64": png,
    }
    saved, _ = await app.state.comment_threads.submit(
        project.id,
        None,
        project.revision,
        CommentThreadCreate.model_validate(
            {
                "position": [0, 0, 0],
                "text": "Synthetic thread",
                "client_message_id": str(uuid4()),
                "annotation": replay,
                "file_attachments": [{"filename": "Drawing.png", "content_base64": png}],
            }
        ),
        actor=EditorPrincipal("fixture-user", "fixture-editor", "fixture-session"),
    )
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        raw = b"ply\nformat ascii 1.0\nelement vertex 0\nend_header\n"
        upload = await client.post(
            "/api/v1/library/uploads",
            json={
                "name": "Synthetic",
                "format": "ply",
                "size_bytes": len(raw),
            },
        )
        assert upload.status_code == 201
        asset = upload.json()
        assert (await client.put(asset["upload_url"], content=raw)).status_code == 204
        assert (await client.post(f"/api/v1/library/{asset['id']}/complete")).status_code == 200
        await app.state.comment_scene_diffs.replace(
            project.id,
            saved.pin.id,
            ReplaceCommentSceneDiff.model_validate(
                {
                    "revision": 0,
                    "operations": [
                        {
                            "op": "create_model",
                            "object_id": str(uuid4()),
                            "data": {
                                "name": "Preview",
                                "asset": {
                                    "asset_id": asset["id"],
                                    "file_id": "main",
                                },
                            },
                        }
                    ],
                }
            ),
        )
        root = f"/api/v1/projects/{project.id}"
        thread = root + f"/comment-pins/{saved.pin.id}/public-thread"
        discovery = root + "/public-comment-scene-diffs"
        message = (await client.get(thread)).json()["messages"][0]
        preview = (await client.get(discovery)).json()["preview_assets"][0]["download_url"]
        paths = [root, thread, discovery, preview]
        paths.extend(message["attachments"][0][k] for k in ("image_url", "thumbnail_url"))
        paths.extend(message["file_attachments"][0][k] for k in ("download_url", "thumbnail_url"))
        for path in paths:
            assert (await client.get(path)).status_code == 200, path

        # Today every project in the public metadata scope is readable. Exercise
        # a change at that actual policy boundary without adding visibility fields.
        public_names = ProjectRepository.readable_project_names
        monkeypatch.setattr(
            ProjectRepository,
            "readable_project_names",
            staticmethod(lambda: public_names().where(ProjectRecord.id != project.id)),
        )
        for path in paths:
            assert (await client.get(path)).status_code == 404, path
        assert (await app.state.comment_threads.get(project.id, saved.pin.id))[0].messages
        assert (await app.state.comment_scene_diffs.get(project.id, saved.pin.id)).state == "draft"
    await app.state.project_repository.close()
