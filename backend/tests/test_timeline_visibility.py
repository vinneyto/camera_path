import asyncio

from conftest import create_editor_app
from httpx import ASGITransport, AsyncClient
from sqlalchemy import text

from camera_path.api import create_app
from camera_path.config import Settings
from camera_path.repositories import ProjectRepository
from camera_path.repositories.scene_object import SceneObjectRepository


async def test_compiled_visibility_targets_are_resolved_at_the_response_revision(
    tmp_path, monkeypatch
):
    repository = ProjectRepository(f"sqlite+aiosqlite:///{tmp_path / 'snapshot.sqlite3'}")
    try:
        await repository.initialize()
        async with repository.engine.connect() as connection:
            assert await connection.scalar(text("PRAGMA journal_mode=WAL")) == "wal"
        settings = Settings(_env_file=None)
        async with (
            AsyncClient(
                transport=ASGITransport(app=create_editor_app(settings, repository)),
                base_url="http://test",
            ) as editor,
            AsyncClient(
                transport=ASGITransport(app=create_app(settings, repository)),
                base_url="http://test",
            ) as guest,
        ):
            created = await editor.post("/api/v1/projects", json={"name": "Visibility snapshot"})
            assert created.status_code == 201
            path = f"/api/v1/projects/{created.json()['id']}"
            placement = await editor.post(
                path + "/scene-objects",
                json={"primitive": '{"type":"cube"}'},
                headers={"If-Match": created.headers["etag"]},
            )
            assert placement.status_code == 201
            object_id = placement.json()["id"]
            tracks = [
                {
                    "property": "visible",
                    "target": {"kind": "placement", "id": object_id},
                    "enabled": True,
                    "keys": [{"id": "hide", "time_seconds": 1, "value": False}],
                }
            ]
            saved = await editor.patch(
                path + "/timeline",
                json={"visibility_tracks": tracks},
                headers={"If-Match": placement.headers["etag"]},
            )
            assert saved.status_code == 200
            reached, release = asyncio.Event(), asyncio.Event()
            resolve = SceneObjectRepository.visibility_target_kinds

            async def hold_reader(session, project_id, target_ids):
                if asyncio.current_task() is reading:
                    # The route has read the project and overlay, but not the scene targets.
                    reached.set()
                    await release.wait()
                return await resolve(session, project_id, target_ids)

            monkeypatch.setattr(
                SceneObjectRepository, "visibility_target_kinds", staticmethod(hold_reader)
            )
            compiled = path + "/trajectory/compiled"
            reading = asyncio.create_task(guest.get(compiled))
            try:
                await asyncio.wait_for(reached.wait(), timeout=5)
                removed = await editor.delete(
                    path + f"/scene-objects/{object_id}",
                    headers={"If-Match": saved.headers["etag"]},
                )
                assert removed.status_code == 204
            finally:
                release.set()
                held = await asyncio.wait_for(reading, timeout=5)
            assert held.status_code == 200
            assert held.headers["etag"] == saved.headers["etag"]
            assert held.content == saved.content
            fresh = await guest.get(compiled)
            assert fresh.status_code == 200
            assert fresh.headers["etag"] != held.headers["etag"]
            assert fresh.headers["etag"] == f'"{saved.json()["revision"] + 1}"'
            assert "visibility_tracks" not in fresh.json()["timeline"]
            assert fresh.json()["timeline"]["stale_visibility_tracks"] == tracks
    finally:
        await repository.close()
