"""Upgrade and downgrade checks on a populated viewport-appearance predecessor."""

import json
import sqlite3
from contextlib import closing

import pytest
from test_comment_scene_diff_migration import migration_config

from alembic import command
from camera_path.viewport_appearance import ViewportAppearance

PREVIOUS = "20261226_0071"
APPEARANCE = "20261227_0072"


def test_appearance_migration_preserves_populated_predecessor(tmp_path, monkeypatch):
    path = tmp_path / "scene.sqlite3"
    config = migration_config(monkeypatch, path)
    command.upgrade(config, PREVIOUS)
    legacy = json.dumps([{"op": "delete_model", "object_id": "legacy-model"}])
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("INSERT INTO projects (id,name,revision) VALUES ('old','Populated',7)")
        db.execute(
            "INSERT INTO comment_pins (id,project_id,position_x,position_y,position_z,status) "
            "VALUES ('legacy','old',0,0,0,'in_progress'), ('receipt','old',1,0,0,'done')"
        )
        db.execute("INSERT INTO comment_scene_diffs VALUES ('legacy',1,?,NULL,NULL)", (legacy,))
        db.execute("INSERT INTO comment_scene_diffs VALUES ('receipt',2,'[]',5,6)")
    command.upgrade(config, APPEARANCE)
    with closing(sqlite3.connect(path)) as db, db:
        project = db.execute("SELECT id,name,revision,viewport_appearance FROM projects").fetchone()
        assert project == ("old", "Populated", 7, None)
        assert ViewportAppearance.from_storage(project[-1]).vignette.enabled is False
        drafts = db.execute("SELECT * FROM comment_scene_diffs ORDER BY pin_id").fetchall()
        assert drafts == [("legacy", 1, legacy, None, None), ("receipt", 2, "[]", 5, 6)]
        db.execute(
            "UPDATE projects SET viewport_appearance=?", ('{"background":{"light":"#ccbbaa"}}',)
        )
    with pytest.raises(RuntimeError, match="custom viewport appearance"):
        command.downgrade(config, PREVIOUS)
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (APPEARANCE,)
        db.execute("UPDATE projects SET viewport_appearance=NULL")
        new_draft = {"commands": [{"op": "set_viewport_vignette", "changes": {"enabled": True}}]}
        db.execute(
            "UPDATE comment_scene_diffs SET operations=? WHERE pin_id='legacy'",
            (json.dumps(new_draft),),
        )
    with pytest.raises(RuntimeError, match="comment proposals use viewport appearance"):
        command.downgrade(config, PREVIOUS)
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (APPEARANCE,)
        db.execute("UPDATE comment_scene_diffs SET operations=? WHERE pin_id='legacy'", (legacy,))
    command.downgrade(config, PREVIOUS)
    command.upgrade(config, APPEARANCE)
    with closing(sqlite3.connect(path)) as db:
        assert (
            db.execute("SELECT id,name,revision,viewport_appearance FROM projects").fetchone()
            == project
        )
        assert db.execute("SELECT * FROM comment_scene_diffs ORDER BY pin_id").fetchall() == drafts
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
