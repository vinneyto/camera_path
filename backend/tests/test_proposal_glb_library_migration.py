"""The additive Library provenance column must not change existing file ownership."""

import sqlite3
from contextlib import closing

import pytest
from alembic.config import Config

from alembic import command
from camera_path.config import settings

PREVIOUS = "20261226_0070"
PROVENANCE = "20261226_0071"


def test_library_provenance_upgrade_and_guarded_downgrade(tmp_path, monkeypatch):
    path = tmp_path / "provenance.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{path}")
    config = Config("alembic.ini")
    command.upgrade(config, PREVIOUS)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("""INSERT INTO library_assets
            (id,name,format,object_key,size_bytes,status,created_at)
            VALUES ('source','Source','glb','source.glb',20,'ready','2026-12-01')""")
        db.execute("""INSERT INTO library_asset_files
            (asset_id,id,position,is_primary,format,object_key,size_bytes)
            VALUES ('source','file',0,1,'glb','source.glb',20)""")
    command.upgrade(config, PROVENANCE)
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute("SELECT id, glb_decomposition FROM library_assets").fetchall() == [
            ("source", None)
        ]
        db.execute(
            "UPDATE library_assets SET glb_decomposition=? WHERE id='source'", ('{"version":1}',)
        )
    with pytest.raises(RuntimeError, match="retain GLB decomposition provenance"):
        command.downgrade(config, PREVIOUS)
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (PROVENANCE,)
        assert db.execute("SELECT glb_decomposition FROM library_assets").fetchone() == (
            '{"version":1}',
        )
        db.execute("UPDATE library_assets SET glb_decomposition=NULL WHERE id='source'")
    command.downgrade(config, PREVIOUS)
    command.upgrade(config, PROVENANCE)
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT asset_id,id,object_key FROM library_asset_files").fetchall() == [
            ("source", "file", "source.glb")
        ]
        assert db.execute("SELECT glb_decomposition FROM library_assets").fetchone() == (None,)
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
