import asyncio
import sqlite3

import pytest
from alembic.config import Config

from alembic import command
from camera_path.config import settings
from camera_path.models import (
    Anchor,
    CameraKeyframe,
    CameraOrientation,
    CameraOrientationKeyframe,
    ChatHistoryMessage,
    DepthOfFieldKeyframe,
    FollowPathAim,
    LookAtPointAim,
    Project,
    ScenePoint,
    ScenePointDepthOfFieldFocus,
    SpeedKeyframe,
    SpiralSegment,
    SplineSegment,
)
from camera_path.repositories import ProjectRepository


def test_cloud_defaults_migration_preserves_existing_rows(tmp_path, monkeypatch) -> None:
    database_path = tmp_path / "clouds.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{database_path}")
    config = Config("alembic.ini")
    command.upgrade(config, "20260924_0006")
    with sqlite3.connect(database_path) as connection:
        connection.execute("INSERT INTO projects (id, name, revision) VALUES ('p', 'P', 0)")
        connection.execute(
            "INSERT INTO library_assets "
            "(id, name, format, object_key, size_bytes, status, created_at) "
            "VALUES ('a', 'A', 'ply', 'a.ply', 1, 'ready', '2026-09-24')"
        )
        connection.execute(
            "INSERT INTO project_clouds (id, project_id, library_asset_id, position, visible) "
            "VALUES ('c', 'p', 'a', 0, 1)"
        )
    command.upgrade(config, "20261101_0015")
    with sqlite3.connect(database_path) as connection:
        assert connection.execute(
            "SELECT default_rotation_x_deg, default_rotation_y_deg, "
            "default_rotation_z_deg, default_scale FROM library_assets"
        ).fetchone() == (0, 0, 0, 1)
        assert connection.execute(
            "SELECT translation_x, translation_y, translation_z, "
            "rotation_x_deg, rotation_y_deg, rotation_z_deg, scale FROM project_clouds"
        ).fetchone() == (0, 0, 0, 0, 0, 0, 1)


@pytest.mark.parametrize("unnamed_check", [False, True])
def test_legacy_snapshot_is_migrated_to_normalized_tables(
    tmp_path, monkeypatch, unnamed_check
) -> None:
    database_path = tmp_path / "legacy.sqlite3"
    database_url = f"sqlite+aiosqlite:///{database_path}"
    monkeypatch.setattr(settings, "database_url", database_url)
    config = Config("alembic.ini")
    command.upgrade(config, "20260920_0001")

    if unnamed_check:
        with sqlite3.connect(database_path) as connection:
            connection.execute("DROP TABLE project_snapshots")
            connection.execute("DROP TABLE projects")
            connection.execute(
                "CREATE TABLE projects (id TEXT PRIMARY KEY NOT NULL, "
                "cursor INTEGER NOT NULL CHECK (cursor >= 0))"
            )
            connection.execute(
                "CREATE TABLE project_snapshots (project_id TEXT NOT NULL, "
                "position INTEGER NOT NULL, payload TEXT NOT NULL, "
                "PRIMARY KEY (project_id, position), "
                "FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE)"
            )

    project = Project(name="Legacy project", revision=7)
    first = Anchor(label="First", surface_position=(0, 0, 0))
    second = Anchor(label="Second", surface_position=(1, 0, 0))
    point = ScenePoint(label="Subject", position=(0, 1, 0))
    segment = SplineSegment(anchor_ids=[first.id, second.id])
    speed = SpeedKeyframe(path_position=0.5, speed=2.0)
    project.anchors = {first.id: first, second.id: second}
    project.scene_points = {point.id: point}
    project.segments = [segment]
    project.motion_profile.keyframes = {speed.id: speed}
    project.chat_history = [ChatHistoryMessage(role="user", content="Keep me")]

    with sqlite3.connect(database_path) as connection:
        connection.execute("INSERT INTO projects (id, cursor) VALUES (?, ?)", (project.id, 3))
        connection.execute(
            "INSERT INTO project_snapshots (project_id, position, payload) VALUES (?, ?, ?)",
            (project.id, 3, project.model_dump_json()),
        )

    command.upgrade(config, "head")

    with sqlite3.connect(database_path) as connection:
        assert connection.execute(
            "SELECT name, revision FROM projects WHERE id = ?", (project.id,)
        ).fetchone() == ("Legacy project", 7)
        assert connection.execute("SELECT COUNT(*) FROM anchors").fetchone() == (2,)
        assert connection.execute("SELECT COUNT(*) FROM scene_points").fetchone() == (1,)
        assert connection.execute("SELECT COUNT(*) FROM trajectory_segments").fetchone() == (1,)
        assert connection.execute("SELECT COUNT(*) FROM segment_anchors").fetchone() == (2,)
        assert connection.execute("SELECT COUNT(*) FROM speed_keyframes").fetchone() == (1,)
        assert connection.execute("SELECT content FROM chat_messages").fetchone() == ("Keep me",)
        table_names = {
            row[0]
            for row in connection.execute("SELECT name FROM sqlite_master WHERE type = 'table'")
        }
        assert "project_snapshots" not in table_names
        assert connection.execute("PRAGMA foreign_key_check").fetchall() == []


def test_missing_snapshots_requires_restore(tmp_path, monkeypatch) -> None:
    database_path = tmp_path / "interrupted.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{database_path}")
    config = Config("alembic.ini")
    command.upgrade(config, "20260920_0001")
    with sqlite3.connect(database_path) as connection:
        connection.execute("DROP TABLE project_snapshots")

    with pytest.raises(RuntimeError, match="restore a pre-migration backup"):
        command.upgrade(config, "head")


def test_shared_aim_keyframe_id_is_scoped_to_project(tmp_path, monkeypatch) -> None:
    database_path = tmp_path / "shared-aim.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{database_path}")
    config = Config("alembic.ini")
    command.upgrade(config, "20260920_0001")
    projects = [Project(name=f"Project {index}") for index in range(2)]
    for project in projects:
        keyframe = CameraKeyframe(id="shared", path_position=0, aim=FollowPathAim())
        project.camera_track.keyframes = {keyframe.id: keyframe}

    with sqlite3.connect(database_path) as connection:
        for project in projects:
            connection.execute("INSERT INTO projects (id, cursor) VALUES (?, 0)", (project.id,))
            connection.execute(
                "INSERT INTO project_snapshots (project_id, position, payload) VALUES (?, 0, ?)",
                (project.id, project.model_dump_json()),
            )

    command.upgrade(config, "head")

    with sqlite3.connect(database_path) as connection:
        assert connection.execute(
            "SELECT project_id, id FROM aim_keyframes ORDER BY project_id"
        ).fetchall() == [(project.id, "shared") for project in sorted(projects, key=lambda p: p.id)]
        assert connection.execute("PRAGMA foreign_key_check").fetchall() == []


def test_existing_normalized_data_moves_to_columns(tmp_path, monkeypatch) -> None:
    database_path = tmp_path / "normalized.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{database_path}")
    config = Config("alembic.ini")
    command.upgrade(config, "20260920_0001")

    project = Project(name="Typed", revision=8)
    anchors = [
        Anchor(
            label=f"Anchor {i}",
            surface_position=(i, 2, 3),
            surface_normal=(0, 0, 1),
            lift=0.5,
            lift_axis="surface_normal",
        )
        for i in range(3)
    ]
    project.anchors = {anchor.id: anchor for anchor in anchors}
    point = ScenePoint(label="Focus", position=(4, 5, 6))
    project.scene_points = {point.id: point}
    project.segments = [
        SplineSegment(anchor_ids=[anchors[0].id, anchors[1].id], tension=0.25),
        SpiralSegment(
            start_anchor_id=anchors[0].id,
            center_anchor_id=anchors[1].id,
            end_anchor_id=anchors[2].id,
            turns=2.5,
            direction="cw",
            radial_law="linear",
            axial_law="linear",
        ),
    ]
    speed = SpeedKeyframe(path_position=0.3, speed=2, interpolation_to_next="linear")
    project.motion_profile.keyframes[speed.id] = speed
    project.camera_track.default_aim = LookAtPointAim(scene_point_id=point.id)
    project.camera_track.world_up = (0, 0, 1)
    aim = CameraKeyframe(path_position=0.5, aim=LookAtPointAim(scene_point_id=point.id))
    project.camera_track.keyframes[aim.id] = aim
    orientation = CameraOrientationKeyframe(
        path_position=0.6, orientation=CameraOrientation(yaw_deg=1, pitch_deg=2, roll_deg=3)
    )
    project.camera_track.default_orientation = CameraOrientation(yaw_deg=4)
    project.camera_track.orientation_keyframes[orientation.id] = orientation
    focus = DepthOfFieldKeyframe(
        path_position=0.8,
        focus=ScenePointDepthOfFieldFocus(scene_point_id=point.id),
        focus_range_scale=0.4,
        bokeh_scale=3.5,
    )
    project.camera_track.depth_of_field_keyframes[focus.id] = focus
    project.chat_history = [ChatHistoryMessage(role="user", content="Preserve")]

    with sqlite3.connect(database_path) as connection:
        connection.execute("INSERT INTO projects (id, cursor) VALUES (?, 0)", (project.id,))
        connection.execute(
            "INSERT INTO project_snapshots (project_id, position, payload) VALUES (?, 0, ?)",
            (project.id, project.model_dump_json()),
        )
    command.upgrade(config, "20260920_0002")
    command.upgrade(config, "head")

    async def check_project() -> None:
        repository = ProjectRepository(settings.database_url)
        try:
            assert await repository.get(project.id) == project
        finally:
            await repository.close()

    asyncio.run(check_project())
    with sqlite3.connect(database_path) as connection:
        for table in (
            "anchors",
            "scene_points",
            "trajectory_segments",
            "speed_keyframes",
            "camera_tracks",
            "aim_keyframes",
            "orientation_keyframes",
            "depth_of_field_keyframes",
        ):
            columns = {row[1] for row in connection.execute(f"PRAGMA table_info({table})")}
            assert "payload" not in columns
        assert connection.execute("PRAGMA foreign_key_check").fetchall() == []


def test_email_auth_migration_preserves_editor_and_revokes_password_only_sessions(
    tmp_path, monkeypatch
):
    database_path = tmp_path / "email-migration.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{database_path}")
    config = Config("alembic.ini")
    command.upgrade(config, "20261011_0012")
    with sqlite3.connect(database_path) as connection:
        connection.execute("INSERT INTO editors VALUES ('editor', 'legacy', 'hash', 'version')")
        connection.execute("INSERT INTO editor_sessions VALUES ('old-session', 9999999999)")
        connection.execute("INSERT INTO projects (id,name,revision) VALUES ('p','Keep me',0)")
    command.upgrade(config, "head")
    with sqlite3.connect(database_path) as connection:
        assert connection.execute(
            "SELECT username,password_hash,credential_version FROM editors"
        ).fetchone() == ("legacy", "hash", "version")
        assert connection.execute("SELECT COUNT(*) FROM editor_sessions").fetchone() == (0,)
        assert connection.execute("SELECT name FROM projects").fetchone() == ("Keep me",)
        assert connection.execute("SELECT COUNT(*) FROM auth_challenges").fetchone() == (0,)
    command.downgrade(config, "20261011_0012")
    with sqlite3.connect(database_path) as connection:
        assert connection.execute("SELECT username FROM editors").fetchone() == ("legacy",)


def test_library_file_upgrade_preserves_populated_database_and_ownership(tmp_path, monkeypatch):
    database_path = tmp_path / "library-upgrade.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{database_path}")
    config = Config("alembic.ini")
    command.upgrade(config, "20261026_0014")
    with sqlite3.connect(database_path) as connection:
        connection.execute("INSERT INTO projects(id,name,revision) VALUES ('p','Scene',7)")
        for asset_id, status in [("ready", "ready"), ("pending", "pending")]:
            connection.execute(
                "INSERT INTO library_assets(id,name,format,object_key,size_bytes,status,created_at,"
                "default_rotation_x_deg,default_scale) VALUES (?,?,?,?,?,?,?,23,2)",
                (asset_id, asset_id, "ply", f"{asset_id}.ply", 4, status, "2026-10-26"),
            )
        connection.execute(
            "INSERT INTO project_clouds(id,project_id,library_asset_id,position,visible) "
            "VALUES ('c','p','ready',0,1)"
        )
    command.upgrade(config, "20261101_0015")
    command.upgrade(config, "20261101_0015")
    with sqlite3.connect(database_path) as connection:
        assets = connection.execute(
            "SELECT id,job_id,object_key,default_rotation_x_deg,default_scale,"
            "thumbnail_key,tags "
            "FROM library_assets ORDER BY id"
        ).fetchall()
        assert all(row[1] is None for row in assets)
        assert connection.execute("SELECT COUNT(*) FROM jobs").fetchone() == (0,)
        assert all(row[2:] == (f"{row[0]}.ply", 23, 2, None, "[]") for row in assets)
        assert connection.execute(
            "SELECT asset_id,id,position,is_primary,object_key,sha256 FROM library_asset_files "
            "ORDER BY asset_id"
        ).fetchall() == [
            ("pending", "main", 0, 1, "pending.ply", None),
            ("ready", "main", 0, 1, "ready.ply", None),
        ]
        assert connection.execute("SELECT revision FROM projects").fetchone() == (7,)
        assert connection.execute("SELECT library_asset_id FROM project_clouds").fetchone() == (
            "ready",
        )
        assert connection.execute("PRAGMA foreign_key_check").fetchall() == []
        connection.execute(
            "INSERT INTO library_asset_files(asset_id,id,position,is_primary,format,object_key,"
            "size_bytes) VALUES ('ready','extra',1,0,'sog','other.sog',8)"
        )
    with pytest.raises(RuntimeError, match="Refusing lossy downgrade"):
        command.downgrade(config, "20261026_0014")


@pytest.mark.parametrize("completed_at", [None, "2026-11-01"])
def test_job_migration_downgrade_preserves_jobs(tmp_path, monkeypatch, completed_at):
    database_path = tmp_path / "job-downgrade.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{database_path}")
    config = Config("alembic.ini")
    command.upgrade(config, "20261101_0015")
    with sqlite3.connect(database_path) as connection:
        connection.execute("INSERT INTO jobs(id,completed_at) VALUES ('job',?)", (completed_at,))
    with pytest.raises(RuntimeError, match="Refusing lossy downgrade"):
        command.downgrade(config, "20261026_0014")
    with sqlite3.connect(database_path) as connection:
        assert connection.execute("SELECT id,completed_at FROM jobs").fetchone() == (
            "job",
            completed_at,
        )


def test_job_migration_round_trip_preserves_original_schema_and_assets(tmp_path, monkeypatch):
    database_path = tmp_path / "job-round-trip.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{database_path}")
    config = Config("alembic.ini")
    command.upgrade(config, "20261026_0014")
    with sqlite3.connect(database_path) as connection:
        connection.execute("INSERT INTO projects(id,name,revision) VALUES ('p','Scene',9)")
        connection.execute(
            "INSERT INTO library_assets(id,name,format,object_key,size_bytes,status,created_at,"
            "default_rotation_x_deg,default_scale) "
            "VALUES ('a','Tree','ply','tree.ply',4,'ready','2026-10-26',23,2)"
        )
        connection.execute(
            "INSERT INTO project_clouds(id,project_id,library_asset_id,position,visible) "
            "VALUES ('c','p','a',0,1)"
        )
        before = connection.execute("SELECT * FROM library_assets").fetchall()
        schema = connection.execute("PRAGMA table_info(library_assets)").fetchall()
    command.upgrade(config, "20261101_0015")
    command.downgrade(config, "20261026_0014")
    with sqlite3.connect(database_path) as connection:
        assert connection.execute("SELECT * FROM library_assets").fetchall() == before
        assert connection.execute("PRAGMA table_info(library_assets)").fetchall() == schema
        tables = {
            r[0] for r in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        assert not {"jobs", "library_asset_files"} & tables
        assert connection.execute("SELECT library_asset_id FROM project_clouds").fetchone() == (
            "a",
        )
        assert connection.execute("SELECT revision FROM projects").fetchone() == (9,)
        assert connection.execute("PRAGMA foreign_key_check").fetchall() == []
    command.upgrade(config, "20261101_0015")
    with sqlite3.connect(database_path) as connection:
        assert connection.execute("SELECT COUNT(*) FROM jobs").fetchone() == (0,)
        assert connection.execute(
            "SELECT asset_id,id,object_key,sha256 FROM library_asset_files"
        ).fetchone() == ("a", "main", "tree.ply", None)
        assert connection.execute("SELECT job_id,job_position FROM library_assets").fetchone() == (
            None,
            None,
        )
        assert connection.execute("PRAGMA foreign_key_check").fetchall() == []


@pytest.mark.parametrize("pending", [False, True])
def test_password_policy_migration_invalidates_otp_only_setup(tmp_path, monkeypatch, pending):
    database_path = tmp_path / "editor-policy.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{database_path}")
    config = Config("alembic.ini")
    command.upgrade(config, "20261208_0038")
    with sqlite3.connect(database_path) as connection:
        connection.execute(
            "INSERT INTO editors VALUES ('editor', 'editor@example.test', 'hash', 'old-version')"
        )
        if pending:
            connection.execute(
                "INSERT INTO editor_password_setups VALUES ('editor', 'old-version', 'bot', 'id')"
            )
        connection.execute(
            "INSERT INTO password_resets "
            "(editor_id, credential_version, provider, challenge_digest, code_digest, "
            "expires_at, resend_at, attempts, delivered) "
            "VALUES ('editor', 'old-version', 'telegram', 'challenge', 'code', 0, 0, 0, 1)"
        )
    command.upgrade(config, "head")
    with sqlite3.connect(database_path) as connection:
        assert (
            connection.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'password_resets'"
            ).fetchone()
            is None
        )
        assert "telegram_setup_binding" in {
            column[1] for column in connection.execute("PRAGMA table_info(auth_challenges)")
        }
        assert connection.execute(
            "SELECT temporary_password_expires_at FROM editors"
        ).fetchone() == (0 if pending else None,)
        assert connection.execute("SELECT COUNT(*) FROM editor_password_setups").fetchone() == (
            int(pending),
        )
    if not pending:
        with sqlite3.connect(database_path) as connection:
            connection.execute("DELETE FROM editors")
            connection.execute("INSERT INTO editor_recreations VALUES ('editor')")
    with pytest.raises(RuntimeError, match="pending temporary editor setup"):
        command.downgrade(config, "20261208_0038")
