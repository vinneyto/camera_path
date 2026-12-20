import sqlite3
from contextlib import closing
from pathlib import Path

import pytest
from alembic.config import Config
from alembic.script import ScriptDirectory

from alembic import command
from camera_path.config import settings

ORIGINALS = "20261220_0065"


def test_originals_revision_roundtrip_and_refusal_to_lose_links(tmp_path, monkeypatch):
    path = tmp_path / "originals.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{path}")
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).resolve().parents[1] / "alembic"))
    script = ScriptDirectory.from_config(config)
    (head,) = script.get_heads()
    assert ORIGINALS in {rev.revision for rev in script.iterate_revisions(head, "base")}
    predecessor = script.get_revision(ORIGINALS).down_revision
    assert predecessor in {"20261220_0063", "20261220_0064"}
    command.upgrade(config, predecessor)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("INSERT INTO projects (id,name,revision) VALUES ('p','example',0)")
        db.execute(
            "INSERT INTO comment_pins (id,project_id,position_x,position_y,position_z) "
            "VALUES ('pin','p',0,0,0)"
        )
        db.execute("INSERT INTO comment_messages (id,pin_id,text) VALUES ('pin','pin','Initial')")
        db.execute("INSERT INTO comment_submissions VALUES ('p','client','digest','pin',0)")
        baseline = db.execute("SELECT * FROM comment_messages").fetchall()
    command.upgrade(config, ORIGINALS)
    command.downgrade(config, predecessor)
    command.upgrade(config, ORIGINALS)

    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        assert db.execute("SELECT * FROM comment_messages").fetchall() == baseline
        assert db.execute("SELECT * FROM comment_submissions").fetchall() == [
            ("p", "client", "digest", "pin", 0),
        ]
        key = "_comment_annotations/originals/private.pdf"
        db.execute(
            "INSERT INTO library_assets (id,name,format,object_key,size_bytes,status,created_at) "
            "VALUES ('asset','Example.pdf','pdf',?,45,'ready','2026-12-20')",
            (key,),
        )
        db.execute(
            "INSERT INTO library_asset_files (asset_id,id,position,is_primary,object_key,"
            "format,size_bytes) VALUES ('asset','main',0,1,?,'pdf',45)",
            (key,),
        )
        with pytest.raises(sqlite3.IntegrityError):
            db.execute("INSERT INTO comment_file_originals VALUES ('asset','bad','p','pin',0)")
        db.execute("INSERT INTO comment_file_originals VALUES ('asset','main','p','pin',0)")
    with pytest.raises(RuntimeError, match="Private comment file links must be retained"):
        command.downgrade(config, predecessor)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (ORIGINALS,)
        assert db.execute("SELECT * FROM comment_file_originals").fetchall() == [
            ("asset", "main", "p", "pin", 0),
        ]
        db.execute("DELETE FROM comment_pins WHERE id='pin'")
        assert db.execute(
            "SELECT project_id,message_id FROM comment_file_originals"
        ).fetchone() == (
            "p",
            None,
        )
        db.execute("DELETE FROM projects WHERE id='p'")
        assert db.execute(
            "SELECT project_id,message_id FROM comment_file_originals"
        ).fetchone() == (
            None,
            None,
        )
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
