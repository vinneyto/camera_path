import json
import sqlite3
from pathlib import Path

import pytest
from alembic.config import Config

from alembic import command
from camera_path.config import settings
from camera_path.persistence import project_bounds

PRIOR = "20261210_0044"


def migration_config():
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).resolve().parents[1] / "alembic"))
    return config


def test_backfill_populated_project_bounds_and_rollback(tmp_path, monkeypatch):
    path = tmp_path / "scene.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{path}")
    config = migration_config()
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


def test_file_bounds_migration_only_backfills_attributable_metadata(tmp_path, monkeypatch):
    path = tmp_path / "file-bounds.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{path}")
    config = migration_config()
    prior = "20261216_0050"  # Bounds runs after the independent scene-light revision.
    command.upgrade(config, prior)
    box = {"min": [-1, -2, -3], "max": [3, 2, 1]}
    with sqlite3.connect(path) as db:
        for id_, fmt, metadata in (
            ("single", "ply", box),
            ("multi", "sog", box),
            ("pending", "ply", box),
            ("image", "png", box),
            ("bad", "ply", {"min": [1, 0, 0], "max": [0, 0, 0]}),
        ):
            key = f"{id_}.{fmt}"
            status = "pending" if id_ == "pending" else "ready"
            db.execute(
                """INSERT INTO library_assets
                (id,name,format,object_key,size_bytes,status,created_at,bbox)
                VALUES (?,?,?,?,4,?,'2026-12-01',?)""",
                (id_, id_, fmt, key, status, json.dumps(metadata)),
            )
            db.execute(
                """INSERT INTO library_asset_files
                (asset_id,id,position,is_primary,format,object_key,size_bytes)
                VALUES (?,'main',0,1,?,?,4)""",
                (id_, fmt, key),
            )
        db.execute("""INSERT INTO library_asset_files
            (asset_id,id,position,is_primary,format,object_key,size_bytes)
            VALUES ('multi','lod',1,0,'ply','another.ply',4)""")
        for project, asset, file in (
            ("one", "single", "main"),
            ("mixed", "multi", "lod"),
            ("primary", "multi", "main"),
        ):
            db.execute(
                "INSERT INTO projects (id,name,revision,bbox) VALUES (?,?,9,?)",
                (project, project, json.dumps(box)),
            )
            db.execute(
                """INSERT INTO scene_objects (
                id,name,project_id,sort_order,visible,library_asset_id,library_asset_file_id,
                position_x,position_y,position_z,quaternion_x,quaternion_y,quaternion_z,
                quaternion_w,scale_x,scale_y,scale_z
                ) VALUES (?, ?, ?, 0, 1, ?, ?, 1,0,0, 0,0,0,1, 1,1,1)""",
                (project, project, project, asset, file),
            )
        light = '{"type":"point","color":"#ffffff","intensity":1}'
        db.execute(
            """INSERT INTO scene_objects (
            id,name,project_id,sort_order,visible,light,
            position_x,position_y,position_z,quaternion_x,quaternion_y,quaternion_z,
            quaternion_w,scale_x,scale_y,scale_z
            ) VALUES ('light','Light','one',1,1,?, 100,0,0, 0,0,0,1, 1,1,1)""",
            (light,),
        )
        db.execute("""INSERT INTO scene_objects (
            id,name,project_id,sort_order,visible,library_asset_id,library_asset_file_id,
            position_x,position_y,position_z,quaternion_x,quaternion_y,quaternion_z,
            quaternion_w,scale_x,scale_y,scale_z
            ) VALUES ('skybox','Skybox','one',2,1,'image','main', 0,0,0, 0,0,0,1, 1,1,1)""")
        # Compare every predecessor column, even when later revisions add new columns.
        asset_columns = ", ".join(
            f'library_assets."{name}"'
            for _, name, *_ in db.execute("PRAGMA table_info(library_assets)")
        )
        select_assets = f"SELECT {asset_columns} FROM library_assets ORDER BY id"
        assets = db.execute(select_assets).fetchall()

    with monkeypatch.context() as migration:

        def fail(_objects):
            raise RuntimeError("Injected file bounds refresh failure")

        migration.setattr(project_bounds, "calculate_project_bbox", fail)
        with pytest.raises(RuntimeError, match="Injected file bounds refresh failure"):
            command.upgrade(config, "head")
    with sqlite3.connect(path) as db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (prior,)
        assert "bbox" not in {
            row[1] for row in db.execute("PRAGMA table_info(library_asset_files)")
        }
        assert db.execute(select_assets).fetchall() == assets

    def assert_upgraded():
        with sqlite3.connect(path) as db:
            known = db.execute(
                "SELECT asset_id,id,bbox FROM library_asset_files WHERE bbox IS NOT NULL"
            ).fetchall()
            assert [(asset, file, json.loads(bounds)) for asset, file, bounds in known] == [
                ("single", "main", box),
            ]
            values = db.execute("SELECT id,revision,bbox FROM projects ORDER BY id").fetchall()
            assert [
                (project, rev, json.loads(bbox) if bbox else None) for project, rev, bbox in values
            ] == [
                ("mixed", 9, None),
                ("one", 9, {"min": [0, -2, -3], "max": [4, 2, 1]}),
                ("primary", 9, None),
            ]
            assert db.execute(select_assets).fetchall() == assets
            assert db.execute("SELECT light FROM scene_objects WHERE id='light'").fetchone() == (
                light,
            )
            assert db.execute("PRAGMA foreign_key_check").fetchall() == []

    command.upgrade(config, "head")
    assert_upgraded()
    command.downgrade(config, prior)
    with sqlite3.connect(path) as db:
        assert "bbox" not in {
            row[1] for row in db.execute("PRAGMA table_info(library_asset_files)")
        }
        assert db.execute(
            "SELECT COUNT(*) FROM projects WHERE revision=9 AND bbox IS NOT NULL"
        ).fetchone() == (3,)
        assert db.execute(select_assets).fetchall() == assets
    command.upgrade(config, "head")
    assert_upgraded()
