import sqlite3
from contextlib import closing

import pytest
from conftest import create_editor_app
from httpx import ASGITransport, AsyncClient

from camera_path.config import Settings
from camera_path.migrate_trajectory_objects_v1 import migrate
from camera_path.models.project import Project
from camera_path.models.scene import Anchor
from camera_path.models.timeline import StoredProjectTimeline
from camera_path.models.trajectory import MotionProfile, SpeedKeyframe, SplineSegment
from camera_path.repositories.project import ProjectRepository
from camera_path.trajectory.compiler import compile_project


def curve(id_, end):
    return {
        "id": id_,
        "name": id_,
        "segments": [{"p0": [0, 0, 0], "p1": [0, 4, 0], "p2": [4, 4, 0], "p3": end}],
    }


async def test_curve_authoring_and_reference_validation(tmp_path):
    repo = ProjectRepository(f"sqlite+aiosqlite:///{tmp_path / 'test.db'}")
    try:
        async with AsyncClient(
            transport=ASGITransport(app=create_editor_app(Settings(_env_file=None), repo)),
            base_url="http://test",
        ) as client:
            created = await client.post("/api/v1/projects", json={"name": "Independent curves"})
            url = f"/api/v1/projects/{created.json()['id']}"
            curves = [curve("a", [4, 0, 0]), curve("b", [5, 0, 0])]
            saved = await client.put(
                url + "/trajectory-objects",
                json={"trajectory_objects": curves},
                headers={"If-Match": created.headers["etag"]},
            )
            assert saved.status_code == 200, saved.text
            assert saved.json()["duration_seconds"] == 0
            assert "timeline" not in saved.json()
            assert [c["id"] for c in saved.json()["trajectory_objects"]] == ["a", "b"]
            assert not saved.json()["position_segments"]
            value = {"kind": "trajectory", "trajectory_id": "a", "u": 0.5}
            position = {
                "kind": "camera_position",
                "keys": [{"id": "one", "time_seconds": 2, "value": value}],
            }
            orientation = {
                "kind": "camera_orientation",
                "keys": [
                    {
                        "id": "two",
                        "time_seconds": 2,
                        "value": {"kind": "trajectory", "trajectory_id": "b", "u": 1},
                    }
                ],
            }
            fov = {
                "kind": "camera_fov",
                "keys": [{"id": "three", "time_seconds": 2, "fov_degrees": 40}],
            }
            patch = await client.patch(
                url + "/timeline",
                json={
                    "camera_position": position,
                    "camera_orientation": orientation,
                    "camera_fov": fov,
                },
                headers={"If-Match": saved.headers["etag"]},
            )
            assert patch.status_code == 200, patch.text
            fresh = await client.get(url + "/trajectory/compiled")
            assert fresh.json() == patch.json()
            tag = {"If-Match": patch.headers["etag"]}
            position["keys"][0]["value"]["trajectory_id"] = "foreign"
            assert (
                await client.patch(
                    url + "/timeline", json={"camera_position": position}, headers=tag
                )
            ).status_code == 422
            assert (
                await client.put(
                    url + "/trajectory-objects",
                    json={"trajectory_objects": [curves[0]]},
                    headers=tag,
                )
            ).status_code == 422
            assert (await client.get(url + "/trajectory/compiled")).json() == fresh.json()
    finally:
        await repo.close()


@pytest.mark.asyncio
async def test_migration_dry_run_atomic_idempotent_and_legacy_preserved(tmp_path):
    path = tmp_path / "legacy.db"
    repo = ProjectRepository(f"sqlite+aiosqlite:///{path}")
    anchors = {
        id_: Anchor(id=id_, label=id_, surface_position=point)
        for id_, point in [("a", (0, 0, 0)), ("b", (5, 2, 0)), ("c", (10, 0, 1))]
    }
    project = Project(
        id="moving",
        anchors=anchors,
        segments=[SplineSegment(anchor_ids=["a", "b", "c"])],
        motion_profile=MotionProfile(
            default_speed=1,
            keyframes={"fast": SpeedKeyframe(id="fast", path_position=0.4, speed=3)},
        ),
    )
    disabled = project.model_copy(deep=True, update={"id": "disabled"})
    broken = project.model_copy(deep=True, update={"id": "broken"})
    # Distinct segment IDs are required by the normalized legacy repository.
    for item in (disabled, broken):
        item.segments[0].id = item.id
        item.motion_profile.keyframes = {}
        item.anchors = {
            key + item.id: anchor.model_copy(update={"id": key + item.id})
            for key, anchor in anchors.items()
        }
        item.segments[0].anchor_ids = [key + item.id for key in anchors]
    await repo.create(project)
    await repo.create(disabled)
    await repo.create(broken)
    await repo.create(Project(id="empty"))
    async with repo.session_factory.begin() as session:
        from camera_path.persistence.records import ProjectTimelineRecord

        session.add(
            ProjectTimelineRecord(
                project_id="disabled",
                data=StoredProjectTimeline(duration_seconds=9, camera_progress=None).to_storage(),
            )
        )
    baseline = {
        id_: compile_project(await repo.get(id_)).model_dump(
            exclude={"revision", "trajectory_objects"}
        )
        for id_ in ("moving", "disabled", "broken", "empty")
    }
    await repo.close()
    with closing(sqlite3.connect(path)) as db, db:
        db.execute(
            "CREATE TRIGGER fail_migration BEFORE UPDATE OF trajectory_objects ON projects "
            "WHEN NEW.id='broken' BEGIN SELECT RAISE(ABORT,'forced failure'); END"
        )
        before = db.execute("SELECT * FROM projects ORDER BY id").fetchall()
    dry = await migrate(path, None, apply=False)
    assert len(dry["migrated"]) == 3 and dry["skipped"] == ["empty"], dry
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute("SELECT * FROM projects ORDER BY id").fetchall() == before
    applied = await migrate(path, None, apply=True)
    assert len(applied["migrated"]) == 2 and applied["failed"][0]["project_id"] == "broken", applied
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute("SELECT * FROM projects WHERE id='broken'").fetchone() == before[0]
        db.execute("DROP TRIGGER fail_migration")
    retry = await migrate(path, None, apply=True)
    assert len(retry["migrated"]) == 1 and len(retry["skipped"]) == 3, retry
    again = await migrate(path, None, apply=True)
    assert not again["migrated"] and not again["failed"]
    repo = ProjectRepository(f"sqlite+aiosqlite:///{path}")
    try:
        for id_, old in baseline.items():
            loaded = await repo.get(id_)
            assert (
                compile_project(loaded).model_dump(exclude={"revision", "trajectory_objects"})
                == old
            )
            assert len(loaded.trajectory_objects) == (0 if id_ == "empty" else 1)
    finally:
        await repo.close()


@pytest.mark.asyncio
async def test_native_geometry_budget_is_atomic_and_reads_reuse_tables(tmp_path, monkeypatch):
    from camera_path.models.trajectory_object import MAX_TRAJECTORY_SEGMENTS
    from camera_path.trajectory import compiler

    # A small budget exercises the same adaptive rejection path without
    # spending thousands of subdivisions just to exhaust the production cap.
    monkeypatch.setattr(compiler, "MAX_TRAJECTORY_ARC_SAMPLES", 130)
    compiler._compile_native_geometry.cache_clear()
    calls = []
    original = compiler._bezier_arc_samples

    def count_samples(points, tolerance, **kwargs):
        calls.append(kwargs)
        return original(points, tolerance, **kwargs)

    monkeypatch.setattr(compiler, "_bezier_arc_samples", count_samples)
    repo = ProjectRepository(f"sqlite+aiosqlite:///{tmp_path / 'budget.db'}")
    try:
        async with AsyncClient(
            transport=ASGITransport(app=create_editor_app(Settings(_env_file=None), repo)),
            base_url="http://test",
        ) as client:
            created = await client.post("/api/v1/projects", json={"name": "Bounded curves"})
            url = f"/api/v1/projects/{created.json()['id']}"
            curves = [curve("a", [4, 0, 0]), curve("b", [5, 0, 0])]
            saved = await client.put(
                url + "/trajectory-objects",
                json={"trajectory_objects": curves},
                headers={"If-Match": created.headers["etag"]},
            )
            assert saved.status_code == 200, saved.text
            initial = saved.json()
            assert (
                sum(len(item["arc_length_table"]) for item in initial["trajectory_objects"]) == 130
            )
            assert len(calls) == 2
            assert (await client.get(url + "/trajectory/compiled")).json() == initial
            assert len(calls) == 2  # cache hit after the write response and a fresh database read

            updated = await client.patch(
                url + "/timeline",
                json={"duration_seconds": 12},
                headers={"If-Match": saved.headers["etag"]},
            )
            assert updated.status_code == 200, updated.text
            assert len(calls) == 2  # timeline revision is not the geometry cache key

            # Renaming preserves the numeric cache but not stale metadata.
            curves[0]["name"] = "Renamed"
            renamed = await client.put(
                url + "/trajectory-objects",
                json={"trajectory_objects": curves},
                headers={"If-Match": updated.headers["etag"]},
            )
            assert renamed.status_code == 200, renamed.text
            assert renamed.json()["trajectory_objects"][0]["name"] == "Renamed"
            assert len(calls) == 2

            # Both individual curves are valid, but the total exceeds the
            # project-wide budget. No authored curves, keys or revision change.
            oversized = [*curves, curve("c", [6, 0, 0])]
            tag = {"If-Match": renamed.headers["etag"]}
            rejected = await client.put(
                url + "/trajectory-objects", json={"trajectory_objects": oversized}, headers=tag
            )
            assert rejected.status_code == 422, rejected.text
            assert "arc sample budget" in rejected.text
            assert (await client.get(url + "/trajectory/compiled")).json() == renamed.json()
            # The failed compilation was not cached or substituted for the saved snapshot.
            assert len(calls) == 5

            # Exceed the actual aggregate segment cap with individually valid
            # connected cubics spread over multiple curves. Reject before sampling.
            def line(id_, count):
                return {
                    "id": id_,
                    "name": id_,
                    "segments": [
                        {"p0": [i, 0, 0], "p1": [i, 0, 0], "p2": [i + 1, 0, 0], "p3": [i + 1, 0, 0]}
                        for i in range(count)
                    ],
                }

            half = MAX_TRAJECTORY_SEGMENTS // 2
            rejected = await client.put(
                url + "/trajectory-objects",
                json={"trajectory_objects": [line("x", half), line("y", half + 1)]},
                headers=tag,
            )
            assert rejected.status_code == 422, rejected.text
            assert "Project trajectory segments exceed" in rejected.text
            assert len(calls) == 5
            assert (await client.get(url + "/trajectory/compiled")).json() == renamed.json()

            # Replacing controls under the same ID must miss the cache.
            changed = [curve("a", [8, 0, 0]), curves[1]]
            edited = await client.put(
                url + "/trajectory-objects", json={"trajectory_objects": changed}, headers=tag
            )
            assert edited.status_code == 200, edited.text
            assert len(calls) == 7
            assert (
                edited.json()["trajectory_objects"][0]["total_length"]
                != initial["trajectory_objects"][0]["total_length"]
            )
            assert (await client.get(url + "/trajectory/compiled")).json() == edited.json()
            assert len(calls) == 7
    finally:
        await repo.close()
        compiler._compile_native_geometry.cache_clear()


def test_adaptive_sampling_cannot_exceed_the_remaining_budget(monkeypatch):
    from camera_path.models.trajectory_object import TrajectoryObject
    from camera_path.trajectory import compiler

    # The minimum depth fits exactly, but the scaled curve requires further
    # subdivision. Guard inside the adaptive loop, not just after allocation.
    monkeypatch.setattr(compiler, "MAX_TRAJECTORY_ARC_SAMPLES", 65)
    compiler._compile_native_geometry.cache_clear()
    controls = curve("curved", [4_000_000, 0, 0])
    controls["segments"][0].update(p1=[0, 4_000_000, 0], p2=[4_000_000, 4_000_000, 0])
    try:
        with pytest.raises(compiler.GeometryError, match="arc sample budget"):
            compiler.compile_trajectory_objects([TrajectoryObject.model_validate(controls)])
        assert compiler._compile_native_geometry.cache_info().currsize == 0
    finally:
        compiler._compile_native_geometry.cache_clear()
