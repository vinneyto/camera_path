import sqlite3
from contextlib import closing
from pathlib import Path

import pytest
from alembic.config import Config
from alembic.script import ScriptDirectory

from alembic import command
from camera_path.config import settings

PRIOR = "20261213_0045"
HEAD = "20261214_0046"


@pytest.fixture
def migration_config():
    # Do not let Alembic's CLI logging config reset pytest capture or disable
    # application loggers when migrations run inside this test process.
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).resolve().parents[1] / "alembic"))
    return config


def test_backfill_existing_pins_and_preserve_first_note_on_roundtrip(
    tmp_path, monkeypatch, migration_config
):
    path = tmp_path / "comments.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{path}")
    config = migration_config
    assert ScriptDirectory.from_config(config).get_heads() == [HEAD]
    command.upgrade(config, PRIOR)

    def tables(connection):
        return {
            name
            for (name,) in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }

    with closing(sqlite3.connect(path)) as connection, connection:
        baseline = tables(connection)
        connection.executemany(
            "INSERT INTO projects (id,name,revision) VALUES (?,?,7)", [("A", "A"), ("B", "B")]
        )
        pins = [("pin-a", "A", 1, 2, 3, "Legacy A"), ("pin-b", "B", 4, 5, 6, "Legacy B")]
        connection.executemany("INSERT INTO comment_pins VALUES (?,?,?,?,?,?)", pins)

    for _ in range(2):
        command.upgrade(config, "head")
        with closing(sqlite3.connect(path)) as connection, connection:
            assert tables(connection) - baseline == {"comment_messages", "comment_submissions"}
            assert [
                col[1] for col in connection.execute("PRAGMA table_info(comment_messages)")
            ] == [
                "sequence",
                "id",
                "pin_id",
                "text",
                "created_at",
                "edited_at",
            ]
            assert connection.execute(
                "SELECT id, pin_id, text, created_at, edited_at "
                "FROM comment_messages ORDER BY pin_id"
            ).fetchall() == [(pin[0], pin[0], pin[-1], None, None) for pin in pins]
            assert connection.execute(
                "SELECT id, revision FROM projects ORDER BY id"
            ).fetchall() == [("A", 7), ("B", 7)]
            assert connection.execute("SELECT * FROM comment_submissions").fetchall() == []
            connection.execute("UPDATE comment_pins SET text = 'Edited A' WHERE id = 'pin-a'")
            connection.execute(
                "UPDATE comment_messages SET text = 'Edited A', edited_at = 99 WHERE id = 'pin-a'"
            )
            connection.execute(
                "INSERT INTO comment_messages (id, pin_id, text, created_at) "
                "VALUES ('reply', 'pin-a', 'Private reply', 100)"
            )
            connection.execute(
                "INSERT INTO comment_submissions VALUES ('A','client','hash','reply',7)"
            )
            assert connection.execute("PRAGMA foreign_key_check").fetchall() == []
        command.downgrade(config, PRIOR)
        pins[0] = (*pins[0][:-1], "Edited A")
        with closing(sqlite3.connect(path)) as connection:
            assert tables(connection) == baseline
            assert connection.execute("SELECT * FROM comment_pins ORDER BY id").fetchall() == pins
            assert connection.execute("SELECT version_num FROM alembic_version").fetchall() == [
                (PRIOR,)
            ]
