import json
import sqlite3
from contextlib import closing

import pytest
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy.exc import IntegrityError

from alembic import command
from camera_path.config import settings

BEFORE_HISTORY = "20261230_0085_comment_timeline_time"
DRAFT_HISTORY = "20261230_0087_scene_history"
INCARNATION = "20261230_0088_scene_incarnation"
TOUCH_SCROLL = "20261230_0086_touch_scroll"
MERGED = "20261230_0089_merge_touch_history"
PRESERVED_TABLES = (
    "projects",
    "scene_objects",
    "scene_edit_history",
    "comment_pins",
    "comment_messages",
)
LEGACY_STEP = {
    "table": "scene_objects",
    "key": ["child"],
    "before": {"position_x": 1},
    "after": {"position_x": 2},
}


def _migrations(path, monkeypatch):
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{path}")
    return Config("alembic.ini")


def _seed_draft(config, path):
    # Run the published Draft schema, rather than stamping or fabricating it.
    command.upgrade(config, DRAFT_HISTORY)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("INSERT INTO projects (id,name,revision) VALUES ('p','Keep scene',8)")
        db.execute("""
            INSERT INTO scene_objects (
                id,name,project_id,sort_order,visible,primitive,parent_id,
                position_x,position_y,position_z,quaternion_x,quaternion_y,quaternion_z,
                quaternion_w,scale_x,scale_y,scale_z
            ) VALUES ('parent','Cube','p',0,1,'{"type":"cube"}',NULL,0,0,0,0,0,0,1,1,1,1),
                     ('child','Cube','p',1,0,'{"type":"cube"}','parent',2,3,4,0,0,0,1,2,3,4)
        """)
        db.execute("""
            INSERT INTO comment_pins
                (id,project_id,position_x,position_y,position_z,scene_object_id)
            VALUES ('pin','p',1,2,3,'child')
        """)
        db.execute(
            "INSERT INTO comment_messages (id,pin_id,text) VALUES ('pin','pin','Original note')"
        )
        db.executemany(
            "INSERT INTO scene_edit_history VALUES ('p','editor',?,'Move cube',?,?)",
            [(7, 0, json.dumps([LEGACY_STEP])), (8, 1, json.dumps([LEGACY_STEP]))],
        )
        original = {}
        for table in PRESERVED_TABLES:
            result = db.execute(f"SELECT * FROM {table} ORDER BY 1,2,3")
            original[table] = ([column[0] for column in result.description], result.fetchall())
        return original


def _assert_database(db, revision, original, *, migrated):
    expected = (revision,) if isinstance(revision, str) else revision
    assert {row[0] for row in db.execute("SELECT version_num FROM alembic_version")} == set(
        expected
    )
    for table, (columns, rows) in original.items():
        extra = {"incarnation"} if table == "scene_objects" and migrated else set()
        assert {c[1] for c in db.execute(f"PRAGMA table_info({table})")} == set(columns) | extra
        result = db.execute(f"SELECT {','.join(columns)} FROM {table} ORDER BY 1,2,3")
        assert result.fetchall() == rows
    assert db.execute("PRAGMA foreign_key_check").fetchall() == []
    assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
    return dict(db.execute("SELECT id,incarnation FROM scene_objects")) if migrated else None


def test_scene_history_upgrade_from_applied_draft_and_roundtrip(tmp_path, monkeypatch):
    path = tmp_path / "draft.sqlite3"
    config = _migrations(path, monkeypatch)
    original = _seed_draft(config, path)
    with closing(sqlite3.connect(path)) as db:
        _assert_database(db, DRAFT_HISTORY, original, migrated=False)

    command.upgrade(config, MERGED)
    command.upgrade(config, MERGED)
    with closing(sqlite3.connect(path)) as db:
        first = _assert_database(db, MERGED, original, migrated=True)
        assert len(set(first.values())) == 2
        assert all(value.startswith("legacy:") for value in first.values())

    command.downgrade(config, DRAFT_HISTORY)
    with closing(sqlite3.connect(path)) as db:
        # Downgrading only the history branch keeps the mobile migration.
        _assert_database(db, (DRAFT_HISTORY, TOUCH_SCROLL), original, migrated=False)
        assert "invert_touch_camera_scroll" in {
            c[1] for c in db.execute("PRAGMA table_info(editor_settings)")
        }

    command.upgrade(config, MERGED)
    with closing(sqlite3.connect(path)) as db:
        renewed = _assert_database(db, MERGED, original, migrated=True)
        assert set(renewed.values()).isdisjoint(first.values())


def test_scene_history_migration_has_one_head_and_fresh_roundtrip(tmp_path, monkeypatch):
    path = tmp_path / "fresh.sqlite3"
    config = _migrations(path, monkeypatch)
    scripts = ScriptDirectory.from_config(config)
    [head] = scripts.get_heads()
    assert MERGED in {s.revision for s in scripts.iterate_revisions(head, DRAFT_HISTORY)}
    assert set(scripts.get_revision(MERGED).down_revision) == {TOUCH_SCROLL, INCARNATION}
    assert scripts.get_revision(INCARNATION).down_revision == DRAFT_HISTORY
    assert INCARNATION in {s.revision for s in scripts.iterate_revisions(head, DRAFT_HISTORY)}

    for _ in range(2):
        command.upgrade(config, "head")
        with closing(sqlite3.connect(path)) as db:
            assert db.execute("SELECT version_num FROM alembic_version").fetchall() == [(head,)]
            assert "incarnation" in {c[1] for c in db.execute("PRAGMA table_info(scene_objects)")}
            assert db.execute("SELECT count(*) FROM scene_edit_history").fetchone() == (0,)
        command.downgrade(config, BEFORE_HISTORY)
        with closing(sqlite3.connect(path)) as db:
            assert "incarnation" not in {
                c[1] for c in db.execute("PRAGMA table_info(scene_objects)")
            }
            assert db.execute("PRAGMA table_info(scene_edit_history)").fetchall() == []


def test_scene_history_backfill_failure_rolls_back_sqlite_ddl(tmp_path, monkeypatch):
    path = tmp_path / "rejected-backfill.sqlite3"
    config = _migrations(path, monkeypatch)
    original = _seed_draft(config, path)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("""
            CREATE TRIGGER reject_backfill BEFORE UPDATE ON scene_objects
            WHEN OLD.id = 'child'
            BEGIN SELECT RAISE(ABORT, 'fixture rejected backfill'); END
        """)

    with pytest.raises(IntegrityError, match="fixture rejected backfill"):
        command.upgrade(config, INCARNATION)
    with closing(sqlite3.connect(path)) as db, db:
        _assert_database(db, DRAFT_HISTORY, original, migrated=False)
        db.execute("DROP TRIGGER reject_backfill")
    command.upgrade(config, INCARNATION)
    with closing(sqlite3.connect(path)) as db:
        _assert_database(db, INCARNATION, original, migrated=True)


def test_scene_history_downgrade_refuses_new_entries_without_mutating_data(tmp_path, monkeypatch):
    from camera_path.services.scene_history_operations import SceneRowOperation

    path = tmp_path / "rejected-downgrade.sqlite3"
    config = _migrations(path, monkeypatch)
    _seed_draft(config, path)
    command.upgrade(config, INCARNATION)
    with closing(sqlite3.connect(path)) as db, db:
        identity = db.execute("SELECT incarnation FROM scene_objects WHERE id='child'").fetchone()[
            0
        ]
        step = SceneRowOperation.model_validate(LEGACY_STEP).model_copy(
            update={
                "before": {"position_x": 2, "incarnation": identity},
                "after": {"position_x": 3, "incarnation": identity},
            }
        )
        payload = f"[{step.model_dump_json()}]"
        db.execute(
            "INSERT INTO scene_edit_history VALUES ('p','editor',9,'Move cube',0,?)", (payload,)
        )

    with pytest.raises(RuntimeError, match="pre-migration backup"):
        command.downgrade(config, DRAFT_HISTORY)
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchall() == [(INCARNATION,)]
        assert db.execute("SELECT incarnation FROM scene_objects WHERE id='child'").fetchone() == (
            identity,
        )
        assert db.execute(
            "SELECT operations FROM scene_edit_history WHERE revision=9"
        ).fetchone() == (payload,)
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []


def test_scene_history_upgrade_from_mobile_scroll_keeps_editor_settings(tmp_path, monkeypatch):
    path = tmp_path / "mobile-scroll.sqlite3"
    config = _migrations(path, monkeypatch)
    command.upgrade(config, TOUCH_SCROLL)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute(
            "INSERT INTO editor_settings (user_id, invert_touch_camera_scroll) VALUES ('editor', 1)"
        )
        db.execute("INSERT INTO projects (id,name,revision) VALUES ('p','Keep scene',8)")
    command.upgrade(config, MERGED)
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchall() == [(MERGED,)]
        assert db.execute(
            "SELECT invert_touch_camera_scroll FROM editor_settings WHERE user_id='editor'"
        ).fetchone() == (1,)
        assert db.execute("SELECT revision FROM projects WHERE id='p'").fetchone() == (8,)
        assert db.execute("SELECT count(*) FROM scene_edit_history").fetchone() == (0,)
        assert "incarnation" in {c[1] for c in db.execute("PRAGMA table_info(scene_objects)")}
        assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
