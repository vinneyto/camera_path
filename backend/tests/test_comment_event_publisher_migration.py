import json
import sqlite3
from contextlib import closing
from pathlib import Path

from alembic.config import Config
from alembic.script import ScriptDirectory

from alembic import command
from camera_path.config import settings


def test_publisher_migration_keeps_legacy_event_unattributed(tmp_path, monkeypatch):
    prior, publisher = "20261218_0055", "20261218_0056"
    identity = [int(i % 5 == 0) for i in range(16)]
    view = {
        "version": 1,
        "css_width": 640,
        "css_height": 480,
        "raster_width": 1280,
        "raster_height": 960,
        "view_matrix": identity,
        "projection_matrix": identity,
        "ndc_depth": "minus_one_to_one",
    }
    database = tmp_path / "publisher.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{database}")
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).resolve().parents[1] / "alembic"))
    scripts = ScriptDirectory.from_config(config)
    (head,) = scripts.get_heads()
    history = {migration.revision for migration in scripts.iterate_revisions(head, "base")}
    assert publisher in history
    assert scripts.get_revision(publisher).down_revision == prior

    command.upgrade(config, prior)
    with closing(sqlite3.connect(database)) as conn, conn:
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("INSERT INTO projects (id,name,revision) VALUES ('p','example',7)")
        conn.execute(
            "INSERT INTO comment_pins (id,project_id,position_x,position_y,position_z,text) "
            "VALUES ('pin','p',0,0,0,'Existing note')"
        )
        conn.execute(
            "INSERT INTO comment_messages (id,pin_id,text,scene_view) "
            "VALUES ('msg','pin','note',?)",
            (json.dumps(view),),
        )
        conn.execute(
            "INSERT INTO comment_event_outbox VALUES ('event','p','pin','msg',1,7,0,10,1,20,11)"
        )

    def assert_migrated():
        with closing(sqlite3.connect(database)) as conn:
            version = conn.execute("SELECT version_num FROM alembic_version").fetchone()
            assert version == (publisher,)
            assert conn.execute(
                "SELECT event_id, attempts, next_attempt_ms, delivered_at_ms, publisher_username "
                "FROM comment_event_outbox"
            ).fetchall() == [("event", 1, 20, 11, None)]
            assert (
                json.loads(conn.execute("SELECT scene_view FROM comment_messages").fetchone()[0])
                == view
            )
            assert conn.execute("PRAGMA foreign_key_check").fetchall() == []

    command.upgrade(config, publisher)
    assert_migrated()
    command.downgrade(config, prior)
    with closing(sqlite3.connect(database)) as conn:
        assert conn.execute("SELECT version_num FROM alembic_version").fetchone() == (prior,)
        assert (
            json.loads(conn.execute("SELECT scene_view FROM comment_messages").fetchone()[0])
            == view
        )
        assert not conn.execute(
            "SELECT name FROM pragma_table_info('comment_event_outbox') "
            "WHERE name = 'publisher_username'"
        ).fetchall()
    command.upgrade(config, publisher)
    assert_migrated()
