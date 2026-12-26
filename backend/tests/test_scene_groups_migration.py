import json
import sqlite3
from contextlib import closing

import pytest
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import event
from sqlalchemy.engine import Engine

from alembic import command
from camera_path.config import settings

PRIOR = "20261226_0069"
GROUPS = "20261226_0070"
MATRIX = [1, 0, 0, 0, 0.25, 1, 0, 0, 0, 0, 1, 0, 8, 0, 0, 1]
TRANSFORMS = """
    position_x,position_y,position_z,quaternion_x,quaternion_y,quaternion_z,quaternion_w,
    scale_x,scale_y,scale_z
"""


def test_scene_group_migration_preserves_rows_links_and_constraints(tmp_path, monkeypatch):
    path = tmp_path / "scene.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{path}")
    config = Config("alembic.ini")
    scripts = ScriptDirectory.from_config(config)
    [head] = scripts.get_heads()
    assert scripts.get_revision(GROUPS).down_revision == PRIOR
    assert GROUPS in {s.revision for s in scripts.iterate_revisions(head, PRIOR)}
    command.upgrade(config, PRIOR)

    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("INSERT INTO projects (id,name,revision) VALUES ('p','p',7),('q','q',8)")
        db.execute("""INSERT INTO library_assets
            (id,name,format,object_key,size_bytes,status,created_at)
            VALUES ('asset','Prop','glb','untouched.glb',4,'ready','2026-12-01')""")
        db.execute("""INSERT INTO library_asset_files
            (asset_id,id,position,is_primary,format,object_key,size_bytes)
            VALUES ('asset','selected',0,1,'glb','untouched.glb',4)""")
        db.execute(f"""INSERT INTO scene_objects (
            id,name,project_id,sort_order,visible,primitive,parent_id,
            library_asset_id,library_asset_file_id,{TRANSFORMS}
        ) VALUES ('parent','Cube','p',0,1,'{{"type":"cube"}}',NULL,NULL,NULL,0,0,0,0,0,0,1,1,1,1),
                 ('child','Prop','p',1,0,NULL,'parent','asset','selected',2,3,4,0,0,0,1,2,3,4),
                 ('other','Cube','q',0,1,'{{"type":"cube"}}',NULL,NULL,NULL,0,0,0,0,0,0,1,1,1,1)""")
        db.execute("""INSERT INTO comment_pins
            (id,project_id,position_x,position_y,position_z,scene_object_id)
            VALUES ('pin','p',1,2,3,'child')""")
        db.execute(
            "INSERT INTO comment_messages (id,pin_id,text) VALUES ('pin','pin','Original note')"
        )
        contract_columns = ",".join(
            row[1] for row in db.execute("PRAGMA table_info(scene_objects)")
        )
        original = db.execute(
            f"SELECT {contract_columns} FROM scene_objects ORDER BY id"
        ).fetchall()

    def enable_foreign_keys(connection, _record):
        cursor = connection.cursor()
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.close()

    event.listen(Engine, "connect", enable_foreign_keys)
    try:
        with pytest.raises(RuntimeError, match="requires foreign_keys=OFF"):
            command.upgrade(config, GROUPS)
    finally:
        event.remove(Engine, "connect", enable_foreign_keys)

    # Fail after the batch DDL by feeding its real FK check one dangling legacy pin.
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("UPDATE comment_pins SET scene_object_id='missing' WHERE id='pin'")
    with pytest.raises(RuntimeError, match="dangling foreign key"):
        command.upgrade(config, GROUPS)
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (PRIOR,)
        assert "is_group" not in {row[1] for row in db.execute("PRAGMA table_info(scene_objects)")}
        assert (
            db.execute(f"SELECT {contract_columns} FROM scene_objects ORDER BY id").fetchall()
            == original
        )
        db.execute("UPDATE comment_pins SET scene_object_id='child' WHERE id='pin'")

    command.upgrade(config, GROUPS)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        assert (
            db.execute(f"SELECT {contract_columns} FROM scene_objects ORDER BY id").fetchall()
            == original
        )
        assert db.execute(
            "SELECT DISTINCT is_group,local_matrix FROM scene_objects"
        ).fetchall() == [(0, None)]
        assert db.execute("SELECT scene_object_id FROM comment_pins").fetchone() == ("child",)
        assert db.execute("SELECT text FROM comment_messages").fetchone() == ("Original note",)
        assert db.execute("SELECT revision FROM projects ORDER BY id").fetchall() == [(7,), (8,)]
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
        with pytest.raises(sqlite3.IntegrityError, match="ck_scene_objects_source"):
            db.execute("UPDATE scene_objects SET is_group=1 WHERE id='child'")
        with pytest.raises(sqlite3.IntegrityError, match="ck_scene_objects_source"):
            db.execute(
                "UPDATE scene_objects SET primitive=NULL, light=?, local_matrix=? "
                "WHERE id='parent'",
                ('{"type":"ambient"}', json.dumps(MATRIX)),
            )
        with pytest.raises(sqlite3.IntegrityError, match="FOREIGN KEY"), db:
            db.execute("UPDATE scene_objects SET parent_id='other' WHERE id='child'")
        with pytest.raises(sqlite3.IntegrityError, match="FOREIGN KEY"):
            db.execute("DELETE FROM library_asset_files WHERE id='selected'")
        db.execute(f"""INSERT INTO scene_objects (
            id,name,project_id,sort_order,visible,is_group,parent_id,{TRANSFORMS}
        ) VALUES ('group','Group','p',2,1,1,'parent',0,0,0,0,0,0,1,1,1,1)""")
        db.execute(
            "UPDATE scene_objects SET parent_id='group', local_matrix=? WHERE id='child'",
            (json.dumps(MATRIX),),
        )

    with pytest.raises(RuntimeError, match="exact local matrices would be lost"):
        command.downgrade(config, PRIOR)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (GROUPS,)
        assert db.execute("SELECT parent_id FROM scene_objects WHERE id='child'").fetchone() == (
            "group",
        )
        db.execute("UPDATE scene_objects SET parent_id='parent',local_matrix=NULL WHERE id='child'")
        db.execute("DELETE FROM scene_objects WHERE id='group'")
    command.downgrade(config, PRIOR)
    command.upgrade(config, GROUPS)

    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        assert (
            db.execute(f"SELECT {contract_columns} FROM scene_objects ORDER BY id").fetchall()
            == original
        )
        assert db.execute("SELECT scene_object_id FROM comment_pins").fetchone() == ("child",)
        db.execute("DELETE FROM projects WHERE id='p'")
        assert db.execute("SELECT id FROM scene_objects").fetchall() == [("other",)]
        assert db.execute("SELECT id FROM comment_pins").fetchall() == []
        assert db.execute("SELECT id FROM comment_messages").fetchall() == []
        assert db.execute("SELECT object_key FROM library_asset_files").fetchall() == [
            ("untouched.glb",)
        ]
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
