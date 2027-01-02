import sqlite3
from contextlib import closing
from pathlib import Path

import pytest
from alembic.config import Config

from alembic import command
from camera_path.config import settings

GRANTS = "20270102_0092_mcp_scene_grants"
PREDECESSOR = "20270101_0091_project_duplicate"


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
