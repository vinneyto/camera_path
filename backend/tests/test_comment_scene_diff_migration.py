import json
import sqlite3
from contextlib import closing
from pathlib import Path

import pytest
from alembic.config import Config
from alembic.script import ScriptDirectory

from alembic import command
from camera_path.config import settings

PREVIOUS = "20261220_0063"
SCENE_DIFF = "20261221_0064"
TABLES = (
    "projects",
    "anchors",
    "comment_pins",
    "comment_messages",
    "archived_comment_threads",
    "comment_annotations",
    "comment_message_attachments",
    "library_assets",
    "library_asset_files",
)


def table_rows(db, tables):
    return {table: db.execute(f"SELECT * FROM {table} ORDER BY 1").fetchall() for table in tables}


def migration_config(monkeypatch, path):
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{path}")
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).resolve().parents[1] / "alembic"))
    return config


def test_fresh_migration_has_single_head_and_empty_downgrade_is_safe(tmp_path, monkeypatch):
    path = tmp_path / "fresh.sqlite3"
    config = migration_config(monkeypatch, path)
    script = ScriptDirectory.from_config(config)
    head = script.get_current_head()  # raises if there is another head
    assert SCENE_DIFF in {rev.revision for rev in script.walk_revisions()}
    assert script.get_revision(SCENE_DIFF).down_revision == PREVIOUS
    command.upgrade(config, "head")
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (head,)
    command.downgrade(config, SCENE_DIFF)
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT count(*) FROM comment_scene_diffs").fetchone() == (0,)
    command.downgrade(config, PREVIOUS)
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (PREVIOUS,)
        assert (
            db.execute("SELECT name FROM sqlite_master WHERE name='comment_scene_diffs'").fetchone()
            is None
        )


def test_populated_upgrade_retains_threads_files_and_rejects_lossy_downgrade(tmp_path, monkeypatch):
    path = tmp_path / "existing.sqlite3"
    config = migration_config(monkeypatch, path)
    command.upgrade(config, PREVIOUS)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("INSERT INTO projects (id,name,revision) VALUES ('p','example',7)")
        db.execute(
            "INSERT INTO anchors (id,project_id,label,surface_position_x,surface_position_y,"
            "surface_position_z,surface_normal_x,surface_normal_y,surface_normal_z,lift,lift_axis) "
            "VALUES ('raised','p','Raised',1,2,3,0,1,0,1,'world_up')"
        )
        db.execute(
            "INSERT INTO archived_comment_threads (anchor_id,snapshot) VALUES ('raised',?)",
            (json.dumps({"base": [1, 2, 3]}),),
        )
        db.execute(
            "INSERT INTO comment_pins (id,project_id,position_x,position_y,position_z,"
            "status,suspended_by_anchor_id) "
            "VALUES ('active','p',0,0,0,'done',NULL), ('raised','p',1,2,3,'in_progress','raised')"
        )
        db.execute(
            "INSERT INTO comment_messages (id,pin_id,text,author_id,created_at,is_solution) "
            "VALUES ('active','active','Question','old-author',10,0),"
            "('solution','active','Answer','old-agent',11,1),"
            "('raised','raised','Archived',NULL,12,0)"
        )
        db.execute(
            "INSERT INTO library_assets (id,name,format,object_key,size_bytes,status,created_at) "
            "VALUES ('file','Private screenshot','png','_comment_annotations/file.png',"
            "9,'ready','2026-12-16')"
        )
        db.execute(
            "INSERT INTO library_asset_files (asset_id,id,position,is_primary,object_key,"
            "format,size_bytes,sha256) "
            "VALUES ('file','main',0,1,'_comment_annotations/file.png','png',9,'unchanged')"
        )
        db.execute("INSERT INTO comment_annotations VALUES ('file','p','raised','raised','{}')")
        db.execute("INSERT INTO comment_message_attachments VALUES ('raised','file')")
        expected = table_rows(db, TABLES)
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []

    command.upgrade(config, SCENE_DIFF)
    with closing(sqlite3.connect(path)) as db, db:
        assert table_rows(db, TABLES) == expected
        assert db.execute("SELECT * FROM comment_scene_diffs").fetchall() == []
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("INSERT INTO comment_scene_diffs VALUES ('active',2,'[]',7,8)")
        db.execute("INSERT INTO comment_scene_diffs VALUES ('raised',1,'[]',NULL,NULL)")
        with pytest.raises(sqlite3.IntegrityError):
            db.execute("INSERT INTO comment_scene_diffs VALUES ('missing',1,'[]',NULL,NULL)")
        before_downgrade = table_rows(db, (*TABLES, "comment_scene_diffs", "alembic_version"))
    with pytest.raises(RuntimeError, match="Cannot downgrade with saved comment scene drafts"):
        command.downgrade(config, PREVIOUS)
    with closing(sqlite3.connect(path)) as db, db:
        assert (
            table_rows(db, (*TABLES, "comment_scene_diffs", "alembic_version")) == before_downgrade
        )
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("DELETE FROM anchors WHERE id='raised'")
        assert db.execute("SELECT pin_id FROM comment_scene_diffs").fetchall() == [("active",)]
        db.execute("DELETE FROM projects WHERE id='p'")
        assert db.execute("SELECT pin_id FROM comment_scene_diffs").fetchall() == []
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
