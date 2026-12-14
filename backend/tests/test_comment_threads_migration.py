import asyncio
import sqlite3
from contextlib import closing
from pathlib import Path
from uuid import uuid4

import pytest
from alembic.config import Config

from alembic import command
from camera_path.config import settings
from camera_path.repositories import ProjectRepository
from camera_path.services.comment_fixes import CommentFixes, FixClaimInput

PRIOR = "20261213_0045"


@pytest.fixture
def migration_config():
    # Do not let Alembic's CLI logging config reset pytest capture or disable
    # application loggers when migrations run inside this test process.
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).resolve().parents[1] / "alembic"))
    return config


def test_backfill_existing_pins_without_changing_scene_revision(
    tmp_path, monkeypatch, migration_config
):
    path = tmp_path / "comments.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{path}")
    config = migration_config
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


def test_execution_receipts_upgrade_and_rollback_preserve_legacy_claim(
    tmp_path, monkeypatch, migration_config
):
    db = tmp_path / "legacy-claim.sqlite3"
    url = f"sqlite+aiosqlite:///{db}"
    monkeypatch.setattr(settings, "database_url", url)
    config = migration_config
    prior = "20261214_0046"
    command.upgrade(config, prior)
    claim_id = str(uuid4())
    with closing(sqlite3.connect(db)) as connection, connection:
        connection.execute("INSERT INTO projects (id, name, revision) VALUES ('p', 'p', 7)")
        connection.execute("INSERT INTO comment_pins VALUES ('pin', 'p', 0, 0, 0, 'Legacy')")
        connection.execute(
            "INSERT INTO comment_messages (id, pin_id, text, kind) "
            "VALUES ('note', 'pin', 'Legacy', 'comment')"
        )
        connection.execute(
            "INSERT INTO comment_fix_requests VALUES "
            "('fix', 'note', 'Legacy', 0, 'claimed', 'receiver', ?)",
            (claim_id,),
        )
    for _ in range(2):
        command.upgrade(config, "head")
        with closing(sqlite3.connect(db)) as connection:
            assert connection.execute(
                "SELECT status, claim_id, execution_token_sha256 FROM comment_fix_requests"
            ).fetchone() == ("claimed", claim_id, None)
            assert connection.execute("SELECT id, revision FROM projects").fetchall() == [("p", 7)]
            assert connection.execute("SELECT * FROM comment_fix_operations").fetchall() == []
            assert connection.execute("PRAGMA foreign_key_check").fetchall() == []

        async def recover():
            repository = ProjectRepository(url)
            try:
                fixes = CommentFixes(repository)
                assert await fixes.held("p", "receiver", None) == ["fix"]
                retry = await fixes.claim("p", "fix", "receiver", FixClaimInput(claim_id=claim_id))
                assert not retry.execute and retry.execution_token is None
                assert retry.work.operation is None
            finally:
                await repository.close()

        asyncio.run(recover())
        command.downgrade(config, prior)
        with closing(sqlite3.connect(db)) as connection:
            assert connection.execute(
                "SELECT status, claim_id FROM comment_fix_requests"
            ).fetchone() == ("claimed", claim_id)
