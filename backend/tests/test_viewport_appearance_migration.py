"""Upgrade and downgrade checks on a populated viewport-appearance predecessor."""

import json
import sqlite3
from contextlib import closing

import pytest
from alembic.script import ScriptDirectory
from test_comment_scene_diff_migration import migration_config

from alembic import command
from camera_path.viewport_appearance import ViewportAppearance

LABELS = "20261228_0072"
APPEARANCE = "20261227_0072"


def test_appearance_migration_preserves_populated_predecessor(tmp_path, monkeypatch):
    path = tmp_path / "scene.sqlite3"
    config = migration_config(monkeypatch, path)
    scripts = ScriptDirectory.from_config(config)
    assert len(scripts.get_heads()) == 1
    assert scripts.get_revision(APPEARANCE).down_revision == LABELS
    command.upgrade(config, LABELS)
    legacy = json.dumps([{"op": "delete_model", "object_id": "legacy-model"}])
    custom = '{"background":{"light":"#ccbbaa"}}'
    new_draft = json.dumps(
        {"commands": [{"op": "set_viewport_vignette", "changes": {"enabled": True}}]}
    )
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("INSERT INTO projects (id,name,revision) VALUES ('old','Populated',7)")
        db.execute("""
            INSERT INTO scene_text_labels
                (id, project_id, position, text, line_mode, format, width_px, max_height_px)
            VALUES ('label', 'old', '[-0.0,2,3]', 'Scene label', 'multiline', 'markdown', 180, 90)
        """)
        labels = db.execute("SELECT * FROM scene_text_labels").fetchall()
        db.execute(
            "INSERT INTO comment_pins (id,project_id,position_x,position_y,position_z,status) "
            "VALUES ('legacy','old',0,0,0,'in_progress'), ('receipt','old',1,0,0,'done')"
        )
        db.execute("INSERT INTO comment_scene_diffs VALUES ('legacy',1,?,NULL,NULL)", (legacy,))
        db.execute("INSERT INTO comment_scene_diffs VALUES ('receipt',2,'[]',5,6)")
        drafts = db.execute("SELECT * FROM comment_scene_diffs ORDER BY pin_id").fetchall()
    command.upgrade(config, APPEARANCE)
    columns = "SELECT id,name,revision,viewport_appearance FROM projects"
    project = ("old", "Populated", 7, None)
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute(columns).fetchone() == project
        assert ViewportAppearance.from_storage(project[-1]).vignette.enabled is False
        assert db.execute("SELECT * FROM scene_text_labels").fetchall() == labels
        assert db.execute("SELECT * FROM comment_scene_diffs ORDER BY pin_id").fetchall() == drafts
        db.execute("UPDATE projects SET viewport_appearance=?", (custom,))
    with pytest.raises(RuntimeError, match="custom viewport appearance"):
        command.downgrade(config, LABELS)
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (APPEARANCE,)
        assert db.execute("SELECT * FROM scene_text_labels").fetchall() == labels
        assert db.execute(columns).fetchone() == (*project[:-1], custom)
        db.execute("UPDATE projects SET viewport_appearance=NULL")
        db.execute(
            "UPDATE comment_scene_diffs SET operations=? WHERE pin_id='legacy'", (new_draft,)
        )
    with pytest.raises(RuntimeError, match="comment proposals use viewport appearance"):
        command.downgrade(config, LABELS)
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (APPEARANCE,)
        assert db.execute("SELECT * FROM scene_text_labels").fetchall() == labels
        assert db.execute(
            "SELECT operations FROM comment_scene_diffs WHERE pin_id='legacy'"
        ).fetchone() == (new_draft,)
        db.execute("UPDATE comment_scene_diffs SET operations=? WHERE pin_id='legacy'", (legacy,))
    command.downgrade(config, LABELS)
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (LABELS,)
        assert "viewport_appearance" not in {
            row[1] for row in db.execute("PRAGMA table_info(projects)")
        }
        assert db.execute("SELECT * FROM scene_text_labels").fetchall() == labels
        assert db.execute("SELECT * FROM comment_scene_diffs ORDER BY pin_id").fetchall() == drafts
    command.upgrade(config, APPEARANCE)
    with closing(sqlite3.connect(path)) as db:
        assert db.execute(columns).fetchone() == project
        assert db.execute("SELECT * FROM comment_scene_diffs ORDER BY pin_id").fetchall() == drafts
        assert db.execute("SELECT * FROM scene_text_labels").fetchall() == labels
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
