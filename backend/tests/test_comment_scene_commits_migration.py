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
