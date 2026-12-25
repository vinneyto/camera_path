import sqlite3
from contextlib import closing

import pytest
from sqlalchemy.exc import OperationalError
from test_comment_scene_diff_migration import migration_config

from alembic import command

PRIOR = "20261222_0068"
REVISION = "20261225_0069"
INDEX = "ix_hermes_comment_job_dispatch"


def test_hermes_job_migration_atomic_round_trip(tmp_path, monkeypatch):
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
        assert db.execute("SELECT id,text,version FROM comment_messages").fetchall() == [
            ("note", "Existing", 1),
        ]
        assert not db.execute("SELECT id FROM hermes_comment_jobs").fetchall()
        db.execute("UPDATE comment_pins SET status='in_progress', hermes_job_id='job'")
        db.execute(
            "INSERT INTO comment_scene_diffs (pin_id,revision,operations) VALUES ('note',1,'[]')"
        )
        db.execute(
            "INSERT INTO hermes_comment_jobs "
            "(id,project_id,pin_id,message_id,message_version,author_id,state,admitted_at) "
            "VALUES ('job','p','note','note',1,'user','published',1)"
        )
    command.downgrade(config, PRIOR)
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT id,text FROM comment_messages").fetchall() == [
            ("note", "Existing")
        ]
        assert db.execute("SELECT status FROM comment_pins").fetchall() == [("not_in_progress",)]
        assert db.execute("SELECT pin_id,revision FROM comment_scene_diffs").fetchall() == [
            ("note", 1)
        ]
        assert not db.execute(
            "SELECT name FROM sqlite_schema WHERE name='hermes_comment_jobs'"
        ).fetchall()
        assert not db.execute("PRAGMA foreign_key_check").fetchall()
