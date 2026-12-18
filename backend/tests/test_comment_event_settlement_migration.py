import sqlite3
from contextlib import closing
from pathlib import Path

from alembic.config import Config
from alembic.script import ScriptDirectory

from alembic import command
from camera_path.config import settings


def test_private_settlement_migration_preserves_existing_work_and_admission(tmp_path, monkeypatch):
    previous, settlement = "20261218_0058", "20261218_0059"
    database = tmp_path / "settlement.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{database}")
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).resolve().parents[1] / "alembic"))
    scripts = ScriptDirectory.from_config(config)
    (head,) = scripts.get_heads()
    assert settlement in {r.revision for r in scripts.iterate_revisions(head, "base")}
    assert scripts.get_revision(settlement).down_revision == previous
    command.upgrade(config, previous)
    with closing(sqlite3.connect(database)) as conn, conn:
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("INSERT INTO projects (id,name,revision) VALUES ('p','example',7)")
        conn.execute(
            "INSERT INTO comment_pins (id,project_id,position_x,position_y,position_z,text) "
            "VALUES ('pin','p',0,0,0,'Existing note')"
        )
        conn.execute("INSERT INTO comment_messages (id,pin_id,text) VALUES ('msg','pin','note')")
        conn.execute(
            "INSERT INTO comment_event_outbox VALUES "
            "('event','p','pin','msg',2,7,0,10,1,20,11,'owner@invalid.test','dest','run',12,NULL)"
        )
        (before,) = conn.execute("SELECT * FROM comment_event_outbox").fetchall()

    for _ in range(2):
        command.upgrade(config, settlement)
        with closing(sqlite3.connect(database)) as conn:
            rows = conn.execute("SELECT * FROM comment_event_outbox").fetchall()
            assert rows == [before + (None,)]
            assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
        command.downgrade(config, previous)
        with closing(sqlite3.connect(database)) as conn:
            assert conn.execute("SELECT * FROM comment_event_outbox").fetchall() == [before]
            messages = conn.execute("SELECT id, text FROM comment_messages").fetchall()
            assert messages == [("msg", "note")]
