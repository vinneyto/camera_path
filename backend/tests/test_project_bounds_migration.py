import json
import sqlite3

import pytest
from alembic.config import Config

from alembic import command
from camera_path.config import settings
from camera_path.persistence import project_bounds

PRIOR = "20261210_0044"


def test_backfill_populated_project_bounds_and_rollback(tmp_path, monkeypatch):
    path = tmp_path / "scene.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{path}")
    config = Config("alembic.ini")
    command.upgrade(config, PRIOR)
    with sqlite3.connect(path) as connection:
        connection.executemany(
            "INSERT INTO projects (id,name,revision) VALUES (?,?,7)",
            [(name, name) for name in ("bounded", "mixed", "empty")],
        )
        connection.execute("""INSERT INTO library_assets
            (id,name,format,object_key,size_bytes,status,created_at)
            VALUES ('older','Legacy','ply','old.ply',4,'ready','2026-09-24')""")
        connection.execute("""INSERT INTO library_asset_files
            (asset_id,id,position,is_primary,format,object_key,size_bytes)
            VALUES ('older','lod-0',0,1,'ply','old.ply',4)""")
        connection.execute(
            """INSERT INTO library_assets
            (id,name,format,object_key,size_bytes,status,created_at,bbox)
            VALUES ('generated','Generated','sog','new.sog',4,'ready','2026-11-06',?)""",
            (json.dumps({"min": [-1, -2, -3], "max": [3, 2, 1]}),),
        )
        connection.execute("""INSERT INTO library_asset_files
            (asset_id,id,position,is_primary,format,object_key,size_bytes)
            VALUES ('generated','sog',0,1,'sog','new.sog',4)""")
        connection.execute("""INSERT INTO scene_objects (
            id,name,project_id,sort_order,visible,primitive,position_x,position_y,position_z,
            quaternion_x,quaternion_y,quaternion_z,quaternion_w,scale_x,scale_y,scale_z
            ) VALUES ('parent','Cube','bounded',1,0,'{"type":"cube"}',3,4,5,0,0,1,1,2,3,4),
                     ('known','Cone','mixed',0,1,'{"type":"cone"}',0,0,0,0,0,0,1,1,1,1)""")
        connection.execute("""INSERT INTO scene_objects (
            id,name,project_id,sort_order,visible,parent_id,library_asset_id,library_asset_file_id,
            position_x,position_y,position_z,quaternion_x,quaternion_y,quaternion_z,quaternion_w,
            scale_x,scale_y,scale_z
            ) VALUES ('child','Model','bounded',0,1,'parent','generated','sog',2,0,0,0,0,0,1,1,1,1),
                     ('missing','Legacy','mixed',1,1,NULL,'older','lod-0',0,0,0,0,0,0,1,1,1,1)""")
        original = connection.execute("SELECT * FROM scene_objects ORDER BY id").fetchall()

    def failed_backfill(_objects):
        raise RuntimeError("Injected backfill failure")

    with monkeypatch.context() as migration:
        migration.setattr(project_bounds, "calculate_project_bbox", failed_backfill)
        with pytest.raises(RuntimeError, match="Injected backfill failure"):
            command.upgrade(config, "head")
    with sqlite3.connect(path) as connection:
        assert connection.execute("SELECT version_num FROM alembic_version").fetchone() == (PRIOR,)
        assert "bbox" not in {row[1] for row in connection.execute("PRAGMA table_info(projects)")}

    command.upgrade(config, "head")
    with sqlite3.connect(path) as connection:
        rows = connection.execute("SELECT id,revision,bbox FROM projects ORDER BY id").fetchall()
        assert [(pid, rev) for pid, rev, _ in rows] == [("bounded", 7), ("empty", 7), ("mixed", 7)]
        bounds = json.loads(rows[0][2])
        assert bounds["min"] == pytest.approx([-3, 3, -7])
        assert bounds["max"] == pytest.approx([9, 14, 9])
        assert [row[2] for row in rows[1:]] == [None, None]
    command.downgrade(config, PRIOR)
    with sqlite3.connect(path) as connection:
        assert "bbox" not in {row[1] for row in connection.execute("PRAGMA table_info(projects)")}
        assert connection.execute("SELECT * FROM scene_objects ORDER BY id").fetchall() == original
        assert connection.execute("PRAGMA foreign_key_check").fetchall() == []
    command.upgrade(config, "head")
    with sqlite3.connect(path) as connection:
        assert (
            connection.execute("SELECT id,revision,bbox FROM projects ORDER BY id").fetchall()
            == rows
        )
