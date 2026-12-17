import json
import sqlite3
from contextlib import closing
from pathlib import Path

import pytest
from alembic.autogenerate import compare_metadata
from alembic.config import Config
from alembic.migration import MigrationContext
from sqlalchemy import create_engine

from alembic import command
from camera_path.config import settings
from camera_path.persistence.records import Base


@pytest.mark.parametrize("archived", [False, True])
def test_local_agent_attribution_migration_refuses_data_loss(tmp_path, monkeypatch, archived):
    previous, attribution = "20261217_0053", "20261217_0054"
    database = tmp_path / "author.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{database}")
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).resolve().parents[1] / "alembic"))
    command.upgrade(config, previous)
    with closing(sqlite3.connect(database)) as conn, conn:
        conn.execute("INSERT INTO projects (id,name,revision) VALUES ('p','example',7)")
        conn.execute(
            "INSERT INTO comment_pins (id,project_id,position_x,position_y,position_z,text) "
            "VALUES ('pin','p',0,0,0,'Existing note')"
        )
        conn.execute("INSERT INTO comment_messages (id,pin_id,text) VALUES ('msg','pin','note')")
        conn.execute("INSERT INTO comment_submissions VALUES ('p','request','digest','msg',6)")

    command.upgrade(config, attribution)
    command.downgrade(config, previous)  # No attribution would be lost.
    command.upgrade(config, attribution)
    with closing(sqlite3.connect(database)) as conn, conn:
        assert conn.execute("SELECT text, author_kind FROM comment_messages").fetchall() == [
            ("note", None)
        ]
        assert conn.execute("SELECT payload_hash FROM comment_submissions").fetchall() == [
            ("digest",)
        ]
        if archived:
            # This branch isolates the archive check; SQL migrations do not import the current ORM.
            conn.execute(
                "INSERT INTO archived_comment_threads (anchor_id, snapshot) VALUES ('raised', ?)",
                (json.dumps({"messages": [{"id": "archived", "author_kind": "local_agent"}]}),),
            )
        else:
            conn.execute("UPDATE comment_messages SET author_kind='local_agent'")

    with pytest.raises(RuntimeError, match="attribution must be retained"):
        command.downgrade(config, previous)
    with closing(sqlite3.connect(database)) as conn:
        assert conn.execute("SELECT version_num FROM alembic_version").fetchone() == (attribution,)


def test_current_migrations_match_orm(tmp_path, monkeypatch):
    database = tmp_path / "head.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{database}")
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).resolve().parents[1] / "alembic"))
    command.upgrade(config, "head")
    engine = create_engine(f"sqlite:///{database}")
    try:
        with engine.connect() as conn:
            assert compare_metadata(MigrationContext.configure(conn), Base.metadata) == []
    finally:
        engine.dispose()
