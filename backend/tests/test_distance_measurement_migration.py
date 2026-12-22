import sqlite3
from contextlib import closing
from pathlib import Path

import pytest
from alembic.autogenerate import compare_metadata
from alembic.config import Config
from alembic.migration import MigrationContext
from alembic.script import ScriptDirectory
from sqlalchemy import create_engine, inspect

from alembic import command
from camera_path.config import settings
from camera_path.persistence.records import Base

PRIOR = "20261221_0065"
MEASUREMENTS = "20261222_0066"


def test_distance_measurement_migration_retains_projects_and_enforces_cascade(
    tmp_path, monkeypatch
):
    path = tmp_path / "measurement.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{path}")
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).resolve().parents[1] / "alembic"))
    scripts = ScriptDirectory.from_config(config)
    assert len(scripts.get_heads()) == 1
    command.upgrade(config, PRIOR)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute(
            "INSERT INTO projects (id,name,revision) "
            "VALUES ('keep','Existing',7),('p','Measured',1)"
        )
    command.upgrade(config, MEASUREMENTS)

    engine = create_engine(f"sqlite:///{path}")
    try:
        with engine.connect() as connection:
            foreign_keys = inspect(connection).get_foreign_keys("distance_measurements")
            assert len(foreign_keys) == 1
            key = foreign_keys[0]
            assert key["constrained_columns"] == ["project_id"]
            assert key["referred_table"] == "projects" and key["referred_columns"] == ["id"]
            assert key["options"]["ondelete"] == "CASCADE"
            context = MigrationContext.configure(
                connection,
                opts={
                    "include_object": lambda obj, name, kind, reflected, other: (
                        name == "distance_measurements"
                        if kind == "table"
                        else obj.table.name == "distance_measurements"
                    ),
                },
            )
            assert compare_metadata(context, Base.metadata) == []
    finally:
        engine.dispose()

    insert = """
        INSERT INTO distance_measurements
        (id, project_id, start_x, start_y, start_z, end_x, end_y, end_z)
        VALUES ('measurement', ?, 1, 2, 3, 1, 5, 7)
    """
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        with pytest.raises(sqlite3.IntegrityError, match="FOREIGN KEY"):
            db.execute(insert, ("missing",))
        db.execute(insert, ("p",))
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []

    with pytest.raises(RuntimeError, match="Remove distance measurements"):
        command.downgrade(config, PRIOR)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (MEASUREMENTS,)
        assert db.execute("SELECT id, project_id FROM distance_measurements").fetchall() == [
            ("measurement", "p")
        ]
        db.execute("DELETE FROM projects WHERE id='p'")
        assert db.execute("SELECT id FROM distance_measurements").fetchall() == []
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []

    command.downgrade(config, PRIOR)
    with closing(sqlite3.connect(path)) as db:
        assert (
            db.execute(
                "SELECT name FROM sqlite_master WHERE name='distance_measurements'"
            ).fetchall()
            == []
        )
        assert db.execute("SELECT id,name,revision FROM projects").fetchall() == [
            ("keep", "Existing", 7)
        ]
    command.upgrade(config, MEASUREMENTS)
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT id,name,revision FROM projects").fetchall() == [
            ("keep", "Existing", 7)
        ]
        assert db.execute("SELECT id FROM distance_measurements").fetchall() == []
