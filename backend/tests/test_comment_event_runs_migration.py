import sqlite3
from contextlib import closing
from pathlib import Path

from alembic.config import Config
from alembic.script import ScriptDirectory

from alembic import command
from camera_path.config import settings


def test_runs_migration_preserves_relay_rows_and_comment_data(tmp_path, monkeypatch):
    previous, runs = "20261218_0056", "20261218_0057"
    database = tmp_path / "runs.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{database}")
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).resolve().parents[1] / "alembic"))
    scripts = ScriptDirectory.from_config(config)
    (head,) = scripts.get_heads()
    assert runs in {migration.revision for migration in scripts.iterate_revisions(head, "base")}
    assert scripts.get_revision(runs).down_revision == previous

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
            "('event','p','pin','msg',1,7,0,10,1,20,11,'editor@example.invalid')"
        )
        before = conn.execute("SELECT * FROM comment_event_outbox").fetchall()

    def assert_upgraded():
        with closing(sqlite3.connect(database)) as conn:
            assert conn.execute("SELECT version_num FROM alembic_version").fetchone() == (runs,)
            assert conn.execute("SELECT * FROM comment_event_outbox").fetchall() == [
                before[0] + (None, None),
            ]
            assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
            assert conn.execute("SELECT id, text FROM comment_messages").fetchall() == [
                ("msg", "note"),
            ]

    command.upgrade(config, runs)
    assert_upgraded()
    command.downgrade(config, previous)
    with closing(sqlite3.connect(database)) as conn:
        assert conn.execute("SELECT * FROM comment_event_outbox").fetchall() == before
    command.upgrade(config, runs)
    assert_upgraded()
