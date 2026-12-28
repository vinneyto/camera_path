"""Migrate actual predecessor rows and refuse rollback that would lose identity."""

import sqlite3
from contextlib import closing

import pytest
from alembic.config import Config
from alembic.script import ScriptDirectory

from alembic import command
from camera_path.config import settings

LABELS = "20261228_0072"
SHARED = "20261227_0073"
OPS = '[ {"op":"delete_model", "object_id":"fixture"} ]'
LEGACY = [("applied", 2, "[]", 7, 8), ("pending", 3, OPS, None, None)]
LABEL_READ = "SELECT id, project_id, position, text, line_mode, format FROM scene_text_labels"
SAVED_LABEL = ("label", "p", "[1.5,2,3]", "kept label", "single-line", "plain")


def test_shared_scene_proposals_migrate_exactly_and_fence_lossy_rollback(tmp_path, monkeypatch):
    path = tmp_path / "proposals.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{path}")
    config = Config("alembic.ini")
    scripts = ScriptDirectory.from_config(config)
    (head,) = scripts.get_heads()
    assert SHARED in {item.revision for item in scripts.iterate_revisions(head, "base")}
    predecessor = scripts.get_revision(SHARED).down_revision
    assert LABELS in {item.revision for item in scripts.iterate_revisions(predecessor, "base")}
    command.upgrade(config, predecessor)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("INSERT INTO projects (id,name,revision) VALUES ('p','P',9),('q','Q',0)")
        db.execute("""INSERT INTO comment_pins (id,project_id,position_x,position_y,position_z)
            VALUES ('applied','p',1,2,3),('pending','p',4,5,6),('unlinked','p',7,8,9),
                   ('foreign','q',-1,-2,-3)""")
        db.executemany("INSERT INTO comment_scene_diffs VALUES (?,?,?,?,?)", LEGACY)
        db.execute(
            "INSERT INTO scene_text_labels (id, project_id, position, text, line_mode, format) "
            "VALUES (?,?,?,?,?,?)",
            SAVED_LABEL,
        )
        db.execute(
            "INSERT INTO comment_messages (id,pin_id,text,created_at,is_solution) "
            "VALUES ('pending','pending','kept',0,0)"
        )

    command.upgrade(config, SHARED)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        read = (
            "SELECT id,revision,operations,reviewed_scene_revision,applied_scene_revision "
            "FROM scene_proposals ORDER BY id"
        )
        assert db.execute(read).fetchall() == LEGACY
        assert db.execute(LABEL_READ).fetchall() == [SAVED_LABEL]
        assert db.execute("SELECT DISTINCT project_id FROM scene_proposals").fetchall() == [("p",)]
        assert (
            db.execute("SELECT name FROM sqlite_master WHERE name='comment_scene_diffs'").fetchone()
            is None
        )
        assert db.execute(
            "SELECT id,proposal_id,position_x,position_y,position_z FROM comment_pins ORDER BY id"
        ).fetchall() == [
            ("applied", "applied", 1, 2, 3),
            ("foreign", None, -1, -2, -3),
            ("pending", "pending", 4, 5, 6),
            ("unlinked", None, 7, 8, 9),
        ]
        assert db.execute("SELECT text FROM comment_messages").fetchall() == [("kept",)]
        assert {fk[2] for fk in db.execute("PRAGMA foreign_key_list(scene_proposals)")} == {
            "projects"
        }
        assert any(
            row[2:5] == ("scene_proposals", "proposal_id", "id")
            for row in db.execute("PRAGMA foreign_key_list(comment_pins)")
        )
        with pytest.raises(sqlite3.IntegrityError):
            db.execute("UPDATE comment_pins SET proposal_id='pending' WHERE id='foreign'")
        with pytest.raises(sqlite3.IntegrityError):
            db.execute("UPDATE scene_proposals SET project_id='q' WHERE id='pending'")
        with pytest.raises(sqlite3.IntegrityError):
            db.execute("DELETE FROM scene_proposals WHERE id='pending'")
        db.execute("UPDATE comment_pins SET proposal_id='pending' WHERE id='unlinked'")
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []

    with pytest.raises(RuntimeError, match="Cannot downgrade.*proposal"):
        command.downgrade(config, predecessor)
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (SHARED,)
        assert db.execute(read).fetchall() == LEGACY
        assert db.execute(LABEL_READ).fetchall() == [SAVED_LABEL]
        assert db.execute(
            "SELECT id FROM comment_pins WHERE proposal_id='pending' ORDER BY id"
        ).fetchall() == [("pending",), ("unlinked",)]
        db.execute("UPDATE comment_pins SET proposal_id=NULL WHERE id='unlinked'")

    command.downgrade(config, predecessor)
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (predecessor,)
        assert db.execute("SELECT * FROM comment_scene_diffs ORDER BY pin_id").fetchall() == LEGACY
        assert db.execute("SELECT text FROM comment_messages").fetchall() == [("kept",)]
        assert db.execute(LABEL_READ).fetchall() == [SAVED_LABEL]
    command.upgrade(config, SHARED)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        assert db.execute(read).fetchall() == LEGACY
        db.execute(
            "INSERT INTO scene_proposals (id,project_id,revision,operations) "
            "VALUES ('new','p',1,?)",
            (OPS,),
        )
        db.execute("UPDATE comment_pins SET proposal_id='new' WHERE id='unlinked'")
    with pytest.raises(RuntimeError, match="Cannot downgrade.*proposal"):
        command.downgrade(config, predecessor)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("UPDATE comment_pins SET proposal_id=NULL WHERE id='unlinked'")
        db.execute("DELETE FROM scene_proposals WHERE id='new'")
        db.execute("DELETE FROM comment_pins WHERE id='applied'")
        assert db.execute(read).fetchall() == LEGACY
    with pytest.raises(RuntimeError, match="Cannot downgrade.*proposal"):
        command.downgrade(config, predecessor)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("DELETE FROM projects WHERE id='p'")
        assert db.execute(read).fetchall() == []
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
