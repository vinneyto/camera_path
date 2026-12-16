import sqlite3
from contextlib import closing
from pathlib import Path

import pytest
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import event
from sqlalchemy.engine import Engine

from alembic import command
from camera_path.config import settings

PRIOR = "20261215_0049"
LIGHTS = "20261216_0050"


def test_scene_lights_migration_preserves_hierarchy_and_pin_references(tmp_path, monkeypatch):
    path = tmp_path / "scene.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{path}")
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).resolve().parents[1] / "alembic"))
    assert len(ScriptDirectory.from_config(config).get_heads()) == 1
    command.upgrade(config, PRIOR)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("INSERT INTO projects (id,name,revision) VALUES ('p','p',7)")
        db.execute("""INSERT INTO scene_objects (
            id,name,project_id,sort_order,visible,primitive,parent_id,
            position_x,position_y,position_z,quaternion_x,quaternion_y,quaternion_z,quaternion_w,
            scale_x,scale_y,scale_z
        ) VALUES ('parent','Cube','p',0,1,'{"type":"cube"}',NULL,0,0,0,0,0,0,1,1,1,1),
                 ('child','Cone','p',1,1,'{"type":"cone"}','parent',0,0,0,0,0,0,1,1,1,1)""")
        db.execute("""INSERT INTO comment_pins
            (id, project_id, position_x, position_y, position_z, text, scene_object_id)
            VALUES ('pin','p',1,2,3,'Public','child')""")
        db.execute("INSERT INTO comment_messages (id,pin_id,text) VALUES ('pin','pin','Public')")
        db.execute("""INSERT INTO anchors (
            id,project_id,label,surface_position_x,surface_position_y,surface_position_z,
            surface_normal_x,surface_normal_y,surface_normal_z,lift,lift_axis
        ) VALUES ('raised','p','Raised',0,0,0,0,1,0,1,'world_up')""")
        db.execute("""INSERT INTO archived_comment_threads (anchor_id,scene_object_id,snapshot)
            VALUES ('raised','child','{}')""")

    def enable_foreign_keys(connection, _record):
        cursor = connection.cursor()
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.close()

    event.listen(Engine, "connect", enable_foreign_keys)
    try:
        with pytest.raises(RuntimeError, match="requires foreign_keys=OFF"):
            command.upgrade(config, LIGHTS)
    finally:
        event.remove(Engine, "connect", enable_foreign_keys)

    command.upgrade(config, LIGHTS)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        assert db.execute(
            "SELECT id, parent_id, light FROM scene_objects ORDER BY id"
        ).fetchall() == [
            ("child", "parent", None),
            ("parent", None, None),
        ]
        assert db.execute("SELECT scene_object_id FROM comment_pins").fetchone() == ("child",)
        assert db.execute("SELECT text FROM comment_messages").fetchone() == ("Public",)
        assert db.execute("SELECT scene_object_id FROM archived_comment_threads").fetchone() == (
            "child",
        )
        assert db.execute("SELECT revision FROM projects").fetchone() == (7,)
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
        with pytest.raises(sqlite3.IntegrityError, match="ck_scene_objects_source"):
            db.execute("UPDATE scene_objects SET light='{}' WHERE id='parent'")
        db.execute("""INSERT INTO scene_objects (
            id,name,project_id,sort_order,visible,light,
            position_x,position_y,position_z,quaternion_x,quaternion_y,quaternion_z,quaternion_w,
            scale_x,scale_y,scale_z
        ) VALUES ('light','Ambient','p',2,1,'{"type":"ambient","intensity":1,"color":"#ffffff"}',
                  0,0,0,0,0,0,1,1,1,1)""")
    with pytest.raises(RuntimeError, match="Remove scene lights"):
        command.downgrade(config, PRIOR)
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (LIGHTS,)
        db.execute("DELETE FROM scene_objects WHERE id='light'")
    command.downgrade(config, PRIOR)
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT id,parent_id FROM scene_objects ORDER BY id").fetchall() == [
            ("child", "parent"),
            ("parent", None),
        ]
        assert db.execute("SELECT scene_object_id FROM comment_pins").fetchone() == ("child",)
        assert db.execute("SELECT scene_object_id FROM archived_comment_threads").fetchone() == (
            "child",
        )
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
