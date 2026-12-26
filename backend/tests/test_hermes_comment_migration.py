import sqlite3
from contextlib import closing

import pytest
from sqlalchemy.exc import OperationalError
from test_comment_scene_diff_migration import migration_config

from alembic import command

PRIOR = "20261222_0068"
REVISION = "20261225_0069"
INDEX = "ix_comment_messages_hermes_pending"


def test_hermes_conversation_migration_atomic_round_trip(tmp_path, monkeypatch):
    path = tmp_path / "hermes.sqlite3"
    config = migration_config(monkeypatch, path)
    command.upgrade(config, PRIOR)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("INSERT INTO projects (id,name,revision) VALUES ('p','Project',4)")
        db.execute(
            "INSERT INTO comment_pins (id,project_id,position_x,position_y,position_z) "
            "VALUES ('note','p',1,2,3)"
        )
        db.execute(
            "INSERT INTO comment_messages (id,pin_id,text) VALUES ('note','note','Existing')"
        )
        db.execute(f"CREATE INDEX {INDEX} ON projects (name)")
        schema = db.execute("SELECT name, sql FROM sqlite_schema ORDER BY name").fetchall()
    with pytest.raises(OperationalError, match=f"index {INDEX} already exists"):
        command.upgrade(config, REVISION)
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (PRIOR,)
        assert db.execute("SELECT name, sql FROM sqlite_schema ORDER BY name").fetchall() == schema
        db.execute(f"DROP INDEX {INDEX}")
    command.upgrade(config, REVISION)
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute(
            "SELECT id,text,version,hermes_pending FROM comment_messages"
        ).fetchall() == [
            ("note", "Existing", 1, 0),
        ]
        assert db.execute("SELECT hermes_turn_message_id FROM comment_pins").fetchone() == (None,)
        db.execute("UPDATE comment_pins SET status='in_progress', hermes_turn_message_id='note'")
        db.execute(
            "INSERT INTO comment_scene_diffs (pin_id,revision,operations) VALUES ('note',1,'[]')"
        )
        db.execute(
            "INSERT INTO comment_messages (id,pin_id,text,hermes_reply_to_sequence,author_kind) "
            "VALUES ('reply','note','Saved reply',1,'local_agent')"
        )
    command.downgrade(config, PRIOR)
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT id,text FROM comment_messages ORDER BY sequence").fetchall() == [
            ("note", "Existing"),
            ("reply", "Saved reply"),
        ]
        assert db.execute("SELECT status FROM comment_pins").fetchall() == [("in_progress",)]
        assert db.execute("SELECT pin_id,revision FROM comment_scene_diffs").fetchall() == [
            ("note", 1)
        ]
        assert not db.execute(
            "SELECT name FROM sqlite_schema WHERE name IN (?, ?)", (INDEX, "hermes_comment_jobs")
        ).fetchall()
        for table in ("comment_pins", "comment_messages"):
            assert all(
                not column[1].startswith("hermes_")
                for column in db.execute(f"PRAGMA table_info({table})")
            )
        assert not db.execute("PRAGMA foreign_key_check").fetchall()
    command.upgrade(config, REVISION)
    with closing(sqlite3.connect(path)) as db:
        assert db.execute(
            "SELECT id,hermes_pending FROM comment_messages ORDER BY sequence"
        ).fetchall() == [("note", 0), ("reply", 0)]
        assert db.execute("SELECT hermes_turn_message_id FROM comment_pins").fetchone() == (None,)
