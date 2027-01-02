import sqlite3
from contextlib import closing
from pathlib import Path

import pytest
from alembic.config import Config
from alembic.script import ScriptDirectory

from alembic import command
from camera_path.config import settings

GRANTS = "20270102_0092_mcp_scene_grants"
PREDECESSOR = "20270101_0091_project_duplicate"
WHEEL = "20270102_0092_wheel_scroll"
MERGE = "20270102_0093_merge_wheel_mcp"


def test_mcp_scene_grants_opt_in_and_rollback(tmp_path, monkeypatch):
    path = tmp_path / "grants.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{path}")
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).parents[1] / "alembic"))
    command.upgrade(config, PREDECESSOR)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("INSERT INTO projects (id,name,revision) VALUES ('p','P',0)")
        db.execute("INSERT INTO mcp_keys VALUES ('a','p','Reader','digest1',0)")
        db.execute("INSERT INTO mcp_keys VALUES ('b','p','Writer','digest2',1)")
    command.upgrade(config, GRANTS)
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute(
            "SELECT id,can_write,scene_read,scene_write FROM mcp_keys ORDER BY id"
        ).fetchall() == [("a", 0, 0, 0), ("b", 1, 0, 0)]
        db.execute("UPDATE mcp_keys SET scene_read=1,scene_write=1 WHERE id='b'")
    with pytest.raises(RuntimeError, match="Revoke expanded MCP keys"):
        command.downgrade(config, PREDECESSOR)
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (GRANTS,)
        db.execute("DELETE FROM mcp_keys WHERE id='b'")
    command.downgrade(config, PREDECESSOR)
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT id,can_write FROM mcp_keys").fetchall() == [("a", 0)]
        assert {row[1] for row in db.execute("PRAGMA table_info(mcp_keys)")} == {
            "id",
            "project_id",
            "name",
            "digest",
            "can_write",
        }


@pytest.mark.parametrize("first", [None, WHEEL, GRANTS])
def test_merge_heads_preserves_keys_and_editor_preferences(tmp_path, monkeypatch, first):
    path = tmp_path / "merge.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{path}")
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).parents[1] / "alembic"))
    assert ScriptDirectory.from_config(config).get_heads() == [MERGE]
    command.upgrade(config, PREDECESSOR)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("INSERT INTO projects (id,name,revision) VALUES ('p','P',7)")
        db.execute("INSERT INTO mcp_keys VALUES ('a','p','Reader','digest1',0)")
        db.execute("INSERT INTO mcp_keys VALUES ('b','p','Writer','digest2',1)")
        db.execute(
            "INSERT INTO editor_settings (user_id,show_grid,invert_touch_camera_scroll)"
            " VALUES ('editor',0,1)"
        )
    if first is not None:
        command.upgrade(config, first)
        with closing(sqlite3.connect(path)) as db, db:
            assert db.execute("SELECT version_num FROM alembic_version").fetchall() == [(first,)]
            if first == WHEEL:
                db.execute("UPDATE editor_settings SET invert_wheel_camera_scroll=1")
            else:
                db.execute("UPDATE mcp_keys SET scene_read=1,scene_write=1 WHERE id='b'")

    command.upgrade(config, "head")
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchall() == [(MERGE,)]
        expanded = int(first == GRANTS)
        assert db.execute(
            "SELECT id,project_id,name,digest,can_write,scene_read,scene_write"
            " FROM mcp_keys ORDER BY id"
        ).fetchall() == [
            ("a", "p", "Reader", "digest1", 0, 0, 0),
            ("b", "p", "Writer", "digest2", 1, expanded, expanded),
        ]
        assert db.execute(
            "SELECT user_id,show_grid,invert_touch_camera_scroll,invert_wheel_camera_scroll"
            " FROM editor_settings"
        ).fetchall() == [("editor", 0, 1, 1 if first == WHEEL else None)]
        assert db.execute("SELECT revision FROM projects WHERE id='p'").fetchone() == (7,)
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
