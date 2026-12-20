import json
import sqlite3
from contextlib import closing
from pathlib import Path

import pytest
from alembic.config import Config
from alembic.script import ScriptDirectory

from alembic import command
from camera_path.config import settings

PREVIOUS = "20261220_0063"
REVISION = "20261220_0064"


def test_upgrade_from_parent_preserves_messages_and_enforces_commit_links(tmp_path, monkeypatch):
    path = tmp_path / "migration.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{path}")
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).resolve().parents[1] / "alembic"))
    command.upgrade(config, PREVIOUS)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("INSERT INTO projects (id,name,revision) VALUES ('p','example',7)")
        for pin in ("a", "b"):
            db.execute(
                "INSERT INTO comment_pins (id,project_id,position_x,position_y,position_z) "
                "VALUES (?,'p',1,2,3)",
                (pin,),
            )
            db.execute(
                "INSERT INTO comment_messages (id,pin_id,text,author_id) VALUES (?,?,?,?)",
                (pin, pin, f"Text {pin}", "editor"),
            )
    scripts = ScriptDirectory.from_config(config)
    [head] = scripts.get_heads()
    assert REVISION in {item.revision for item in scripts.iterate_revisions(head, PREVIOUS)}
    assert scripts.get_revision(REVISION).down_revision == PREVIOUS
    command.upgrade(config, REVISION)
    with closing(sqlite3.connect(path)) as db:
        db.execute("PRAGMA foreign_keys=ON")
        records = db.execute(
            "SELECT id,pin_id,text,author_id FROM comment_messages ORDER BY id"
        ).fetchall()
        assert records == [("a", "a", "Text a", "editor"), ("b", "b", "Text b", "editor")]
        insert = (
            "INSERT INTO comment_scene_commits "
            "(id,pin_id,message_id,published_revision,forward,inverse) "
            "VALUES (?,?,?,?,?,?)"
        )
        with pytest.raises(sqlite3.IntegrityError), db:
            db.execute(insert, ("wrong", "a", "b", 8, "[]", "[]"))
        with db:
            db.execute(insert, ("first", "a", "a", 8, "[]", "[]"))
        with pytest.raises(sqlite3.IntegrityError), db:
            db.execute(insert, ("duplicate", "a", "a", 9, "[]", "[]"))
        with pytest.raises(sqlite3.IntegrityError), db:
            db.execute("DELETE FROM comment_messages WHERE id='a'")
        with pytest.raises(RuntimeError, match="scene commit history"):
            command.downgrade(config, PREVIOUS)
        with db:
            db.execute("DELETE FROM comment_pins WHERE id='a'")
        assert db.execute("SELECT * FROM comment_scene_commits").fetchall() == []
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
    command.downgrade(config, PREVIOUS)
    command.upgrade(config, REVISION)
    with closing(sqlite3.connect(path)) as db:
        assert (
            db.execute("SELECT id,pin_id,text,author_id FROM comment_messages").fetchall()
            == records[1:]
        )
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (REVISION,)


def test_identity_migration_backfills_live_and_historical_placements(tmp_path, monkeypatch):
    path = tmp_path / "identities.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{path}")
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).resolve().parents[1] / "alembic"))
    command.upgrade(config, REVISION)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        db.execute(
            "INSERT INTO projects (id,name,revision) VALUES ('p','example',7),('q','other',0)"
        )
        for project_id, oid in (("p", "live"), ("q", "other-live")):
            db.execute(
                "INSERT INTO scene_objects (id,project_id,name,primitive,sort_order,visible,"
                "position_x,position_y,position_z,quaternion_x,quaternion_y,quaternion_z,"
                'quaternion_w,scale_x,scale_y,scale_z) VALUES (?,?,?,\'{"type":"cube"}\','
                "0,1,0,0,0,0,0,0,1,1,1,1)",
                (oid, project_id, oid),
            )
        db.execute(
            "INSERT INTO comment_pins (id,project_id,position_x,position_y,position_z) "
            "VALUES ('note','p',1,2,3)"
        )
        db.execute("INSERT INTO comment_messages (id,pin_id,text) VALUES ('reply','note','Update')")
        forward = [
            {"op": "update", "object_id": "live", "changes": {"parent_id": None}},
            {"op": "delete", "object_id": "deleted"},
        ]
        inverse = [
            {
                "op": "create",
                "object_id": "deleted",
                "data": {"name": "Gone", "primitive": {"type": "cube"}},
            },
            {"op": "update", "object_id": "live", "changes": {"parent_id": "old-parent"}},
        ]
        db.execute(
            "INSERT INTO comment_scene_commits "
            "(id,pin_id,message_id,published_revision,forward,inverse) "
            "VALUES ('c','note','reply',7,?,?)",
            (json.dumps(forward), json.dumps(inverse)),
        )

    command.upgrade(config, "head")
    with closing(sqlite3.connect(path)) as db:
        db.execute("PRAGMA foreign_keys=ON")
        identities = "SELECT id,project_id FROM scene_object_identities ORDER BY id"
        assert db.execute(identities).fetchall() == [
            ("deleted", "p"),
            ("live", "p"),
            ("old-parent", "p"),
            ("other-live", "q"),
        ]
        assert db.execute("SELECT id FROM scene_objects ORDER BY id").fetchall() == [
            ("live",),
            ("other-live",),
        ]
        assert db.execute("SELECT id,message_id FROM comment_scene_commits").fetchall() == [
            ("c", "reply")
        ]
        with pytest.raises(RuntimeError, match="scene object identities"):
            command.downgrade(config, REVISION)
        with db:
            db.execute("DELETE FROM projects WHERE id='p'")
        assert db.execute(identities).fetchall() == [("other-live", "q")]
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
    command.downgrade(config, REVISION)
    command.upgrade(config, "head")
    with closing(sqlite3.connect(path)) as db:
        assert db.execute(identities).fetchall() == [("other-live", "q")]
