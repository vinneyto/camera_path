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

PREDECESSOR = "20261231_0090_trajectory_objects"
DUPLICATE = "20270101_0091_project_duplicate"


def test_duplicate_receipts_upgrade_rollback_and_cascade(tmp_path, monkeypatch):
    path = tmp_path / "duplicate.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{path}")
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).parents[1] / "alembic"))
    scripts = ScriptDirectory.from_config(config)
    (head,) = scripts.get_heads()
    assert DUPLICATE in {item.revision for item in scripts.iterate_revisions(head, "base")}
    assert scripts.get_revision(DUPLICATE).down_revision == PREDECESSOR
    command.upgrade(config, PREDECESSOR)

    with closing(sqlite3.connect(path)) as db, db:
        db.execute("INSERT INTO projects (id,name,revision) VALUES ('source','Source',8)")
        db.execute(
            "INSERT INTO project_timelines VALUES ('source', ?)", ('{"duration_seconds":12}',)
        )
        # Force an error after CREATE TABLE: neither the table nor its stamp may remain.
        db.execute("CREATE INDEX ix_project_duplicate_receipts_copy_id ON projects (name)")
    with pytest.raises(Exception, match="index .* already exists"):
        command.upgrade(config, DUPLICATE)
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchall() == [(PREDECESSOR,)]
        assert not db.execute("PRAGMA table_info(project_duplicate_receipts)").fetchall()
        db.execute("DROP INDEX ix_project_duplicate_receipts_copy_id")

    command.upgrade(config, head)
    engine = create_engine(f"sqlite:///{path}")
    try:
        with engine.connect() as conn:
            context = MigrationContext.configure(conn)
            assert compare_metadata(context, Base.metadata) == []
    finally:
        engine.dispose()
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        assert db.execute("SELECT id,name,revision FROM projects").fetchall() == [
            ("source", "Source", 8)
        ]
        assert db.execute("SELECT data FROM project_timelines").fetchall() == [
            ('{"duration_seconds":12}',)
        ]
        db.execute("INSERT INTO projects (id,name,revision) VALUES ('copy','Copy',0)")
        db.execute("""
            INSERT INTO project_duplicate_receipts
              (source_id,actor_id,request_id,source_revision,requested_name,copy_id)
              VALUES ('source','actor','attempt',8,NULL,'copy')
        """)
        db.execute("DELETE FROM projects WHERE id='copy'")
        assert db.execute("SELECT copy_id FROM project_duplicate_receipts").fetchall() == [(None,)]
        assert not db.execute("PRAGMA foreign_key_check").fetchall()
    # Later revisions downgrade independently. Test the duplication revision's
    # refusal from its own stamp, after checking metadata at the current head.
    command.downgrade(config, DUPLICATE)
    with pytest.raises(RuntimeError, match="Cannot downgrade.*receipts"):
        command.downgrade(config, PREDECESSOR)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        assert db.execute("SELECT version_num FROM alembic_version").fetchall() == [(DUPLICATE,)]
        assert db.execute("SELECT copy_id FROM project_duplicate_receipts").fetchall() == [(None,)]
        db.execute("DELETE FROM projects WHERE id='source'")
        assert not db.execute("SELECT 1 FROM project_duplicate_receipts").fetchall()
    command.downgrade(config, PREDECESSOR)
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchall() == [(PREDECESSOR,)]
        assert not db.execute("PRAGMA table_info(project_duplicate_receipts)").fetchall()
