import sqlite3
from contextlib import closing

import pytest
from alembic.config import Config
from alembic.script import ScriptDirectory

from alembic import command
from camera_path.config import settings

PREDECESSOR = "20261228_0074"
TIMELINE = "20261228_0084_project_timeline"


def test_seconds_overlay_is_additive_and_refuses_a_lossy_schema_downgrade(tmp_path, monkeypatch):
    path = tmp_path / "timeline.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{path}")
    config = Config("alembic.ini")
    scripts = ScriptDirectory.from_config(config)
    (head,) = scripts.get_heads()
    assert TIMELINE in {item.revision for item in scripts.iterate_revisions(head, "base")}
    assert scripts.get_revision(TIMELINE).down_revision == PREDECESSOR
    command.upgrade(config, PREDECESSOR)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("INSERT INTO projects (id,name,revision) VALUES ('old','Legacy',8)")
    command.upgrade(config, TIMELINE)
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute("SELECT id,name,revision FROM projects").fetchall() == [
            ("old", "Legacy", 8)
        ]
        assert db.execute("SELECT * FROM project_timelines").fetchall() == []
        db.execute("INSERT INTO project_timelines VALUES ('old', ?)", ('{"duration_seconds":12}',))
    with pytest.raises(RuntimeError, match="Cannot downgrade.*authored project timelines"):
        command.downgrade(config, PREDECESSOR)
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (TIMELINE,)
        assert db.execute("SELECT data FROM project_timelines").fetchone() == (
            '{"duration_seconds":12}',
        )
        db.execute("DELETE FROM project_timelines WHERE project_id='old'")
    command.downgrade(config, PREDECESSOR)
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT id,name,revision FROM projects").fetchall() == [
            ("old", "Legacy", 8)
        ]
        assert db.execute("PRAGMA table_info(project_timelines)").fetchall() == []
