import sqlite3

from alembic.config import Config

from alembic import command
from camera_path.config import settings

PRIOR = "20261213_0045"


def test_backfill_existing_pins_without_changing_scene_revision(tmp_path, monkeypatch):
    path = tmp_path / "comments.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{path}")
    config = Config("alembic.ini")
    command.upgrade(config, PRIOR)
    with sqlite3.connect(path) as connection:
        connection.executemany(
            "INSERT INTO projects (id,name,revision) VALUES (?,?,7)", [("A", "A"), ("B", "B")]
        )
        pins = [("pin-a", "A", 1, 2, 3, "Legacy A"), ("pin-b", "B", 4, 5, 6, "Legacy B")]
        connection.executemany("INSERT INTO comment_pins VALUES (?,?,?,?,?,?)", pins)

    for _ in range(2):
        command.upgrade(config, "head")
        with sqlite3.connect(path) as connection:
            assert connection.execute(
                "SELECT pin_id, kind, text, created_at FROM comment_messages ORDER BY pin_id"
            ).fetchall() == [
                ("pin-a", "comment", "Legacy A", None),
                ("pin-b", "comment", "Legacy B", None),
            ]
            assert connection.execute(
                "SELECT id, revision FROM projects ORDER BY id"
            ).fetchall() == [("A", 7), ("B", 7)]
            assert connection.execute("SELECT COUNT(*) FROM comment_fix_requests").fetchone() == (
                0,
            )
            assert connection.execute("PRAGMA foreign_key_check").fetchall() == []
        command.downgrade(config, PRIOR)
        with sqlite3.connect(path) as connection:
            assert connection.execute("SELECT * FROM comment_pins ORDER BY id").fetchall() == pins
            assert not connection.execute(
                "SELECT name FROM sqlite_master WHERE name = 'comment_messages'"
            ).fetchall()
