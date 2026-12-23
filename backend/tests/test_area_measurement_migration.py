import sqlite3
from contextlib import closing
from pathlib import Path

import pytest
from alembic.autogenerate import compare_metadata
from alembic.config import Config
from alembic.migration import MigrationContext
from alembic.script import ScriptDirectory
from sqlalchemy import create_engine, event, inspect
from sqlalchemy.engine import Engine
from sqlalchemy.exc import OperationalError

from alembic import command
from camera_path.config import settings
from camera_path.persistence.records import Base

PRIOR = "20261222_0066"
AREA = "20261222_0067"
TABLE = "area_measurements"
INDEX = "ix_area_measurements_project_id"
STAMP = "SELECT version_num FROM alembic_version"
SCHEMA = "SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY name"


@pytest.fixture
def area_db(tmp_path, monkeypatch):
    path = tmp_path / "area.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{path}")
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).resolve().parents[1] / "alembic"))
    return config, path


def test_area_upgrade_rolls_back_ddl_and_stamp_on_failure_and_can_retry(area_db):
    config, path = area_db
    scripts = ScriptDirectory.from_config(config)
    assert len(scripts.get_heads()) == 1
    assert scripts.get_revision(AREA).down_revision == PRIOR
    command.upgrade(config, PRIOR)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute(
            "INSERT INTO projects (id,name,revision) "
            "VALUES ('keep','Existing',7),('p','Measured',1)"
        )
        db.execute("""
            INSERT INTO distance_measurements
            (id, project_id, start_x, start_y, start_z, end_x, end_y, end_z)
            VALUES ('d','keep',0,0,0,1,1,1)
        """)
        db.execute(f"CREATE INDEX {INDEX} ON projects (name)")
        before = db.execute(SCHEMA).fetchall()
    with pytest.raises(OperationalError, match=f"index {INDEX} already exists"):
        command.upgrade(config, AREA)
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute(STAMP).fetchone() == (PRIOR,)
        assert db.execute(SCHEMA).fetchall() == before
        db.execute(f"DROP INDEX {INDEX}")
    command.upgrade(config, AREA)

    engine = create_engine(f"sqlite:///{path}")
    try:
        with engine.connect() as connection:
            (key,) = inspect(connection).get_foreign_keys(TABLE)
            assert key["constrained_columns"] == ["project_id"]
            assert key["referred_table"] == "projects" and key["referred_columns"] == ["id"]
            assert key["options"]["ondelete"] == "CASCADE"
            # Compare the table created by the pinned historical revision,
            # not unrelated tables added to the current ORM by later migrations.
            context = MigrationContext.configure(
                connection,
                opts={
                    "include_object": lambda obj, name, kind, reflected, other: (
                        name == TABLE if kind == "table" else obj.table.name == TABLE
                    ),
                },
            )
            assert compare_metadata(context, Base.metadata) == []
    finally:
        engine.dispose()

    insert = """
        INSERT INTO area_measurements (id, project_id, vertices, triangles, area_world_sq, anchor)
        VALUES ('a', ?, '[[0,0,0],[1,0,0],[0,1,0]]', '[[0,1,2]]', 0.5, '[0.333,0.333,0]')
    """
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        with pytest.raises(sqlite3.IntegrityError, match="FOREIGN KEY"):
            db.execute(insert, ("missing",))
        db.execute(insert, ("p",))
    with pytest.raises(RuntimeError, match="Remove area measurements"):
        command.downgrade(config, PRIOR)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        assert db.execute(STAMP).fetchone() == (AREA,)
        assert db.execute("SELECT id,project_id FROM area_measurements").fetchall() == [("a", "p")]
        db.execute("DELETE FROM projects WHERE id='p'")
        assert db.execute("SELECT id FROM area_measurements").fetchall() == []
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []

    command.downgrade(config, PRIOR)
    with closing(sqlite3.connect(path)) as db:
        assert db.execute(STAMP).fetchone() == (PRIOR,)
        assert db.execute("SELECT name FROM sqlite_schema WHERE name=?", (TABLE,)).fetchall() == []
        assert db.execute("SELECT id,name,revision FROM projects").fetchall() == [
            ("keep", "Existing", 7)
        ]
        assert db.execute("SELECT id,project_id FROM distance_measurements").fetchall() == [
            ("d", "keep")
        ]
    command.upgrade(config, AREA)
    with closing(sqlite3.connect(path)) as db:
        assert db.execute(STAMP).fetchone() == (AREA,)
        assert db.execute("SELECT id FROM area_measurements").fetchall() == []


def test_area_downgrade_holds_write_lock_when_checking_for_rows(area_db):
    config, path = area_db
    command.upgrade(config, AREA)
    checked = False

    def try_other_writer(conn, cursor, statement, params, context, executemany):
        if statement == "SELECT 1 FROM area_measurements LIMIT 1":
            nonlocal checked
            checked = True
            with (
                closing(sqlite3.connect(path, timeout=0)) as writer,
                pytest.raises(sqlite3.OperationalError, match="database is locked"),
            ):
                writer.execute("BEGIN IMMEDIATE")

    event.listen(Engine, "before_cursor_execute", try_other_writer)
    try:
        command.downgrade(config, PRIOR)
    finally:
        event.remove(Engine, "before_cursor_execute", try_other_writer)
    assert checked
    with closing(sqlite3.connect(path)) as db:
        assert db.execute(STAMP).fetchone() == (PRIOR,)
