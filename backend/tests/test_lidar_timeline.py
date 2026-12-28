import asyncio

import pytest
from conftest import create_editor_app
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select, text

from camera_path.api import create_app
from camera_path.config import Settings
from camera_path.persistence.records import LidarKeyframeRecord
from camera_path.repositories import ProjectRepository
from camera_path.repositories.lidar_timeline import LidarTimelineRepository


@pytest.fixture
async def repository(tmp_path):
    repo = ProjectRepository(f"sqlite+aiosqlite:///{tmp_path / 'lidar.sqlite3'}")
    yield repo
    await repo.close()


@pytest.mark.parametrize("change", ["update", "delete", "create"])
async def test_lidar_get_keeps_body_and_revision_in_one_snapshot(repository, monkeypatch, change):
    # WAL lets the route writer commit while the reader holds its snapshot.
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
            transport=ASGITransport(app=create_app(settings, repository)), base_url="http://test"
        ) as guest,
    ):
        project = (await editor.post("/api/v1/projects", json={"name": "LiDAR snapshot"})).json()
        url = f"/api/v1/projects/{project['id']}/camera/lidar"
        if change != "create":
            seeded = await editor.patch(
                url, json={"horizontal_resolution": 12}, headers={"If-Match": '"0"'}
            )
            assert seeded.status_code == 200
        before = await guest.get(url)
        previous_etag = '"0"' if change == "create" else '"1"'
        next_etag = '"1"' if change == "create" else '"2"'
        assert before.status_code == 200
        assert before.headers["ETag"] == previous_etag
        if change == "create":
            assert before.json() == {"lidar_keyframe": None}
        else:
            assert before.json()["lidar_keyframe"]["horizontal_resolution"] == 12

        reached, release = asyncio.Event(), asyncio.Event()
        original_get = LidarTimelineRepository.get

        async def hold_reader(repo, project_id):
            if asyncio.current_task() is reading and project_id == project["id"]:
                # The project revision has been selected; the LiDAR row has not.
                reached.set()
                await release.wait()
            return await original_get(repo, project_id)

        monkeypatch.setattr(LidarTimelineRepository, "get", hold_reader)
        reading = asyncio.create_task(guest.get(url))
        try:
            await asyncio.wait_for(reached.wait(), timeout=5)
            headers = {"If-Match": previous_etag}
            if change == "delete":
                write = await editor.delete(url, headers=headers)
                assert write.status_code == 204
                expected_after = {"lidar_keyframe": None}
            else:
                write = await editor.patch(url, json={"horizontal_resolution": 24}, headers=headers)
                assert write.status_code == 200
                expected_after = write.json()
                assert expected_after["lidar_keyframe"]["horizontal_resolution"] == 24
            assert write.headers["ETag"] == next_etag
        finally:
            release.set()
            held = await asyncio.wait_for(reading, timeout=5)

        after = await guest.get(url)
        assert after.status_code == 200
        assert (after.headers["ETag"], after.json()) == (next_etag, expected_after)
        assert held.status_code == 200
        assert (held.headers["ETag"], held.json()) == (previous_etag, before.json())
        assert "Cache-Control" not in held.headers


async def test_single_presence_keyframe_survives_reload_updates_and_other_edits(repository):
    app = create_editor_app(Settings(_env_file=None), repository)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        project = (await client.post("/api/v1/projects", json={"name": "LiDAR"})).json()
        url = f"/api/v1/projects/{project['id']}/camera/lidar"
        assert (await client.get(url)).json() == {"lidar_keyframe": None}
        assert (await client.patch(url, json={})).status_code == 428
        response = await client.patch(url, json={}, headers={"If-Match": '"0"'})
        assert response.status_code == 200
        assert response.headers["ETag"] == '"1"'
        first = response.json()["lidar_keyframe"]
        assert first["path_position"] == 0
        assert (
            first["vertical_fov_deg"],
            first["horizontal_resolution"],
            first["vertical_resolution"],
        ) == (60, 512, 32)
        assert (await client.patch(url, json={}, headers={"If-Match": '"0"'})).status_code == 409
        updated = await client.patch(
            url,
            json={"vertical_fov_deg": 90, "horizontal_resolution": 1024, "vertical_resolution": 64},
            headers={"If-Match": '"1"'},
        )
        key = updated.json()["lidar_keyframe"]
        assert key["id"] == first["id"]
        assert key["path_position"] == 0
        # An aggregate edit by existing clients must preserve the new resource.
        await client.post(
            f"/projects/{project['id']}/anchors", json={"label": "A", "surface_position": [1, 2, 3]}
        )
        readback = await client.get(url)
        assert readback.headers["ETag"] == '"3"'
        assert readback.json()["lidar_keyframe"] == key
        reloaded = await repository.get(project["id"])
        assert reloaded.camera_track.lidar_keyframe.model_dump() == key
        response = await client.delete(url, headers={"If-Match": '"3"'})
        assert response.status_code == 204
        assert (await client.get(url)).json() == {"lidar_keyframe": None}
        await client.patch(url, json={}, headers={"If-Match": '"4"'})
        await client.delete(f"/api/v1/projects/{project['id']}", headers={"If-Match": '"5"'})
        missing = await client.get(url)
        assert missing.status_code == 404
        assert "ETag" not in missing.headers
        async with repository.session_factory() as session:
            assert list(await session.scalars(select(LidarKeyframeRecord))) == []


@pytest.mark.parametrize(
    "payload",
    [
        {"vertical_fov_deg": 0},
        {"vertical_fov_deg": 180},
        {"horizontal_resolution": 0},
        {"horizontal_resolution": 4097},
        {"vertical_resolution": 257},
        {"vertical_resolution": 1.5},
        {"path_position": 0.5},
        {"keyframes": []},
    ],
)
async def test_invalid_or_animated_settings_are_rejected(repository, payload):
    app = create_editor_app(Settings(_env_file=None), repository)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        project = (await client.post("/api/v1/projects", json={})).json()
        url = f"/api/v1/projects/{project['id']}/camera/lidar"
        assert (
            await client.patch(url, json=payload, headers={"If-Match": '"0"'})
        ).status_code == 422
        assert (await client.get(url)).json() == {"lidar_keyframe": None}


async def test_partial_settings_and_clear_reset_remove_the_presence_resource(repository):
    from camera_path.models import LidarSettings, ProjectCreate
    from camera_path.services.projects import ProjectService
    from camera_path.services.timelines import TimelineService
    from camera_path.services.trajectory import TrajectoryService

    projects = ProjectService(repository)
    timelines = TimelineService(repository)
    project = await projects.create_project(ProjectCreate(name="Static settings"))
    configured = await timelines.set_lidar(project.id, LidarSettings(horizontal_resolution=1024))
    updated = await timelines.set_lidar(project.id, LidarSettings(vertical_fov_deg=90))
    assert updated.camera_track.lidar_keyframe.horizontal_resolution == 1024
    assert updated.camera_track.lidar_keyframe.id == configured.camera_track.lidar_keyframe.id
    await TrajectoryService(repository).clear_trajectory(project.id)
    assert (await repository.get(project.id)).camera_track.lidar_keyframe is None
    await timelines.set_lidar(project.id, LidarSettings())
    await projects.reset_project(project.id)
    assert (await repository.get(project.id)).camera_track.lidar_keyframe is None


async def test_create_defaults_preserves_existing_lidar_and_recreates_after_deletion(repository):
    from camera_path.models import LidarKeyframe, LidarSettings, ProjectCreate
    from camera_path.services.projects import ProjectService
    from camera_path.services.timelines import TimelineService

    project = await ProjectService(repository).create_project(ProjectCreate(name="Defaults"))
    timelines = TimelineService(repository)
    configured = await timelines.set_lidar(
        project.id, LidarSettings(vertical_fov_deg=90, horizontal_resolution=1024)
    )
    original = configured.camera_track.lidar_keyframe
    repeated = await timelines.set_lidar(project.id, LidarSettings())
    assert repeated.camera_track.lidar_keyframe == original
    assert (await repository.get(project.id)).camera_track.lidar_keyframe == original

    await timelines.set_lidar(project.id, None)
    recreated = await timelines.set_lidar(project.id, LidarSettings())
    keyframe = recreated.camera_track.lidar_keyframe
    assert keyframe.id != original.id
    assert keyframe == LidarKeyframe(id=keyframe.id)
    assert (await repository.get(project.id)).camera_track.lidar_keyframe == keyframe
