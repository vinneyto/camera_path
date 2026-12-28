"""Exercise preview-origin storage over the exact shared-proposal predecessor."""

import sqlite3
from contextlib import closing

import pytest
from sqlalchemy import event
from sqlalchemy.engine import Engine
from alembic.config import Config
from alembic.script import ScriptDirectory

from alembic import command
from camera_path.config import settings

LABELS = "20261228_0072"
APPEARANCE = "20261227_0072"
SHARED = "20261227_0073"
PREVIEW = "20261228_0074"
SAVED_APPEARANCE = '{"background":{"light":"#ad9789"}}'


def test_preview_origin_migration_keeps_legacy_peers_and_receipts(tmp_path, monkeypatch):
    path = tmp_path / "preview.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{path}")
    config = Config("alembic.ini")
    scripts = ScriptDirectory.from_config(config)
    (head,) = scripts.get_heads()
    assert PREVIEW in {item.revision for item in scripts.iterate_revisions(head, "base")}
    assert scripts.get_revision(PREVIEW).down_revision == SHARED
    predecessor = scripts.get_revision(SHARED).down_revision
    assert predecessor == APPEARANCE
    assert scripts.get_revision(APPEARANCE).down_revision == LABELS
    command.upgrade(config, predecessor)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("INSERT INTO projects (id,name,revision) VALUES ('p','P',8)")
        db.execute("UPDATE projects SET viewport_appearance=? WHERE id='p'", (SAVED_APPEARANCE,))
        db.execute(
            "INSERT INTO scene_text_labels (id,project_id,position,text,line_mode,format) "
            "VALUES ('label','p','[1,2,3]','kept label','single-line','plain')"
        )
        db.execute(
            "INSERT INTO comment_pins (id,project_id,position_x,position_y,position_z) "
            "VALUES ('linked','p',1,2,3),('ordinary','p',-1,-2,-3),('draft','p',0,1,2)"
        )
        db.execute(
            "INSERT INTO comment_scene_diffs "
            "(pin_id,revision,operations,reviewed_scene_revision,applied_scene_revision) "
            "VALUES ('linked',3,'[]',7,8), ('draft',2,'[]',NULL,NULL)"
        )
        db.execute(
            "INSERT INTO comment_messages (id,pin_id,text,created_at,is_solution) "
            "VALUES ('linked','linked','legacy content',0,0)"
        )
        db.execute("INSERT INTO comment_submissions VALUES ('p','client','digest','linked',7)")

    pin_columns = "id,proposal_id,position_x,position_y,position_z"
    legacy = [
        ("draft", "draft", 0, 1, 2),
        ("linked", "linked", 1, 2, 3),
        ("ordinary", None, -1, -2, -3),
    ]
    receipt = ("linked", 3, "[]", 7, 8)
    draft = ("draft", 2, "[]", None, None)
    command.upgrade(config, PREVIEW)
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute(
            f"SELECT {pin_columns},preview_origin FROM comment_pins ORDER BY id"
        ).fetchall() == [(*row, 0) for row in legacy]
        assert db.execute("SELECT * FROM comment_submissions").fetchall() == [
            ("p", "client", "digest", "linked", 7)
        ]
        assert db.execute("SELECT text FROM comment_messages").fetchall() == [("legacy content",)]
        assert db.execute(
            "SELECT id,revision,operations,reviewed_scene_revision,applied_scene_revision "
            "FROM scene_proposals ORDER BY id"
        ).fetchall() == [draft, receipt]
        assert db.execute("SELECT text FROM scene_text_labels").fetchone() == ("kept label",)
        db.execute(
            "INSERT INTO comment_pins (id,project_id,proposal_id,"
            "position_x,position_y,position_z,preview_origin) "
            "VALUES ('preview','p','draft',4,5,6,1)"
        )
        assert db.execute(
            "SELECT id FROM comment_pins WHERE proposal_id='draft' ORDER BY id"
        ).fetchall() == [("draft",), ("preview",)]

    with pytest.raises(RuntimeError, match="Cannot downgrade.*preview geometry"):
        command.downgrade(config, SHARED)
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (PREVIEW,)
        assert db.execute(
            "SELECT preview_origin FROM comment_pins WHERE id='preview'"
        ).fetchone() == (1,)
        db.execute("DELETE FROM comment_pins WHERE id='preview'")

    blocked = []

    def race_preview_insert(_conn, _cursor, statement, *_args):
        if statement != "SELECT 1 FROM comment_pins WHERE preview_origin LIMIT 1":
            return
        with closing(sqlite3.connect(path, timeout=0)) as writer, writer:
            with pytest.raises(sqlite3.OperationalError, match="database is locked"):
                writer.execute(
                    "INSERT INTO comment_pins (id,project_id,proposal_id,"
                    "position_x,position_y,position_z,preview_origin) "
                    "VALUES ('racer','p','draft',4,5,6,1)"
                )
            blocked.append(True)

    event.listen(Engine, "after_cursor_execute", race_preview_insert)
    try:
        command.downgrade(config, SHARED)
    finally:
        event.remove(Engine, "after_cursor_execute", race_preview_insert)
    assert blocked == [True]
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

    command.downgrade(config, predecessor)
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (predecessor,)
        assert db.execute("SELECT * FROM comment_scene_diffs ORDER BY pin_id").fetchall() == [
            draft,
            receipt,
        ]
        assert db.execute("SELECT viewport_appearance FROM projects").fetchone() == (
            SAVED_APPEARANCE,
        )
        assert db.execute("SELECT text FROM comment_messages").fetchall() == [("legacy content",)]
        assert db.execute("SELECT text FROM scene_text_labels").fetchone() == ("kept label",)
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
