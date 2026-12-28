"""Exercise preview-origin storage over the exact shared-proposal predecessor."""

import sqlite3
from contextlib import closing

import pytest
from alembic.config import Config
from alembic.script import ScriptDirectory

from alembic import command
from camera_path.config import settings

SHARED = "20261227_0073"
PREVIEW = "20261228_0074"


def test_preview_origin_migration_keeps_legacy_peers_and_receipts(tmp_path, monkeypatch):
    path = tmp_path / "preview.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{path}")
    config = Config("alembic.ini")
    scripts = ScriptDirectory.from_config(config)
    (head,) = scripts.get_heads()
    assert PREVIEW in {item.revision for item in scripts.iterate_revisions(head, "base")}
    assert scripts.get_revision(PREVIEW).down_revision == SHARED
    command.upgrade(config, SHARED)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("INSERT INTO projects (id,name,revision) VALUES ('p','P',8)")
        db.execute(
            "INSERT INTO scene_proposals (id,project_id,revision,operations) "
            "VALUES ('draft','p',3,'[]')"
        )
        db.execute(
            "INSERT INTO comment_pins (id,project_id,proposal_id,position_x,position_y,position_z) "
            "VALUES ('linked','p','draft',1,2,3),('ordinary','p',NULL,-1,-2,-3)"
        )
        db.execute(
            "INSERT INTO comment_messages (id,pin_id,text,created_at,is_solution) "
            "VALUES ('linked','linked','legacy content',0,0)"
        )
        db.execute("INSERT INTO comment_submissions VALUES ('p','client','digest','linked',7)")

    pin_columns = "id,proposal_id,position_x,position_y,position_z"
    legacy = [("linked", "draft", 1, 2, 3), ("ordinary", None, -1, -2, -3)]
    command.upgrade(config, PREVIEW)
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute(
            f"SELECT {pin_columns},preview_origin FROM comment_pins ORDER BY id"
        ).fetchall() == [(*row, 0) for row in legacy]
        assert db.execute("SELECT * FROM comment_submissions").fetchall() == [
            ("p", "client", "digest", "linked", 7)
        ]
        assert db.execute("SELECT text FROM comment_messages").fetchall() == [("legacy content",)]
        assert db.execute("SELECT id,revision,operations FROM scene_proposals").fetchall() == [
            ("draft", 3, "[]")
        ]
        db.execute(
            "INSERT INTO comment_pins (id,project_id,proposal_id,"
            "position_x,position_y,position_z,preview_origin) "
            "VALUES ('preview','p','draft',4,5,6,1)"
        )

    with pytest.raises(RuntimeError, match="Cannot downgrade.*preview geometry"):
        command.downgrade(config, SHARED)
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (PREVIEW,)
        assert db.execute(
            "SELECT preview_origin FROM comment_pins WHERE id='preview'"
        ).fetchone() == (1,)
        db.execute("DELETE FROM comment_pins WHERE id='preview'")

    command.downgrade(config, SHARED)
    with closing(sqlite3.connect(path)) as db:
        assert (
            db.execute(f"SELECT {pin_columns} FROM comment_pins ORDER BY id").fetchall() == legacy
        )
        assert not any(
            row[1] == "preview_origin" for row in db.execute("PRAGMA table_info(comment_pins)")
        )
        assert db.execute("SELECT * FROM comment_submissions").fetchall() == [
            ("p", "client", "digest", "linked", 7)
        ]
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
