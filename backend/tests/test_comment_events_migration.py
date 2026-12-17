import sqlite3
from contextlib import closing
from pathlib import Path

import pytest
from alembic.autogenerate import compare_metadata
from alembic.config import Config
from alembic.migration import MigrationContext
from alembic.script import ScriptDirectory
from sqlalchemy import create_engine

from alembic import command
from camera_path.config import settings
from camera_path.persistence.records import Base


def test_outbox_migration_round_trip_matches_metadata(tmp_path, monkeypatch):
    previous, outbox = "20261216_0052", "20261217_0053"
    database = tmp_path / "outbox.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{database}")
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).resolve().parents[1] / "alembic"))
    scripts = ScriptDirectory.from_config(config)
    assert scripts.get_heads() == [outbox]
    assert scripts.get_revision(outbox).down_revision == previous
    command.upgrade(config, previous)
    with closing(sqlite3.connect(database)) as conn, conn:
        conn.execute("INSERT INTO projects (id,name,revision) VALUES ('p','example',7)")
        conn.execute(
            "INSERT INTO comment_pins (id,project_id,position_x,position_y,position_z,text) "
            "VALUES ('pin','p',0,0,0,'Existing note')"
        )
        conn.execute("INSERT INTO comment_messages (id,pin_id,text) VALUES ('msg','pin','note')")
        conn.execute("INSERT INTO comment_submissions VALUES ('p','request','digest','msg',6)")
    command.upgrade(config, outbox)
    engine = create_engine(f"sqlite:///{database}")
    try:
        with engine.connect() as conn:
            assert compare_metadata(MigrationContext.configure(conn), Base.metadata) == []
    finally:
        engine.dispose()
    with closing(sqlite3.connect(database)) as conn, conn:
        conn.execute("PRAGMA foreign_keys=ON")
        insert = "INSERT INTO comment_event_outbox VALUES (?,?,?, ?,1,7,0,1700000000000,0,0,NULL)"
        assert conn.execute("SELECT count(*) FROM comment_event_outbox").fetchone() == (0,)
        with pytest.raises(sqlite3.IntegrityError, match="FOREIGN KEY"):
            conn.execute(insert, ("absent", "p", "pin", "no-msg"))
        conn.execute(insert, ("test-event", "p", "pin", "msg"))
        with pytest.raises(sqlite3.IntegrityError, match="UNIQUE"):
            conn.execute(insert, ("duplicate", "p", "pin", "msg"))
    command.downgrade(config, previous)
    with closing(sqlite3.connect(database)) as conn:
        assert conn.execute("SELECT version_num FROM alembic_version").fetchone() == (previous,)
        assert (
            conn.execute(
                "SELECT name FROM sqlite_master WHERE name='comment_event_outbox'"
            ).fetchone()
            is None
        )
    command.upgrade(config, outbox)
    with closing(sqlite3.connect(database)) as conn, conn:
        conn.execute("PRAGMA foreign_keys=ON")
        assert conn.execute("SELECT version_num FROM alembic_version").fetchone() == (outbox,)
        assert conn.execute("SELECT text FROM comment_messages").fetchall() == [("note",)]
        assert conn.execute("SELECT message_id FROM comment_submissions").fetchall() == [("msg",)]
        assert conn.execute("SELECT count(*) FROM comment_event_outbox").fetchone() == (0,)
        conn.execute(insert, ("cascade", "p", "pin", "msg"))
        conn.execute("DELETE FROM projects WHERE id='p'")
        assert conn.execute("SELECT count(*) FROM comment_event_outbox").fetchone() == (0,)
        assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
