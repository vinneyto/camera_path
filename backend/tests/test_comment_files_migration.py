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
    predecessor = "20261220_0064"
    prior = "20261220_0063"
    assert script.get_revision(ORIGINALS).down_revision == predecessor
    assert script.get_revision(predecessor).down_revision == prior
    command.upgrade(config, prior)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("INSERT INTO projects (id,name,revision) VALUES ('p','example',0)")
        db.execute(
            "INSERT INTO comment_pins (id,project_id,position_x,position_y,position_z) "
            "VALUES ('pin','p',0,0,0)"
        )
        db.execute("INSERT INTO comment_messages (id,pin_id,text) VALUES ('pin','pin','Initial')")
        db.execute("INSERT INTO comment_submissions VALUES ('p','client','digest','pin',0)")
        baseline = db.execute("SELECT * FROM comment_messages").fetchall()
    command.upgrade(config, predecessor)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        assert db.execute("SELECT * FROM comment_messages").fetchall() == baseline
        db.execute("INSERT INTO comment_messages (id,pin_id,text) VALUES ('result','pin','Commit')")
        db.execute(
            "INSERT INTO comment_scene_commits "
            "(id,pin_id,message_id,published_revision,forward,inverse) "
            "VALUES ('commit','pin','result',1,'[]','[]')"
        )
        baseline = db.execute("SELECT * FROM comment_messages").fetchall()
        commits = db.execute("SELECT * FROM comment_scene_commits").fetchall()
    command.upgrade(config, ORIGINALS)
    command.downgrade(config, predecessor)
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (predecessor,)
        assert not db.execute(
            "SELECT name FROM sqlite_schema WHERE name IN "
            "('comment_file_originals', 'revoke_originals_on_comment_message_delete')"
        ).fetchall()
        assert db.execute("SELECT * FROM comment_messages").fetchall() == baseline
        assert db.execute("SELECT * FROM comment_scene_commits").fetchall() == commits
    command.upgrade(config, ORIGINALS)

    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        assert db.execute("SELECT * FROM comment_messages").fetchall() == baseline
        assert db.execute("SELECT * FROM comment_scene_commits").fetchall() == commits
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
        db.execute("INSERT INTO comment_messages (id,pin_id,text) VALUES ('reply','pin','Reply')")
        db.execute(
            "INSERT INTO library_assets (id,name,format,object_key,size_bytes,status,created_at) "
            "VALUES ('reply-asset','Reply.pdf','pdf',?,45,'ready','2026-12-20')",
            ("_comment_annotations/originals/reply.pdf",),
        )
        db.execute(
            "INSERT INTO library_asset_files (asset_id,id,position,is_primary,object_key,"
            "format,size_bytes) VALUES ('reply-asset','main',0,1,?,'pdf',45)",
            ("_comment_annotations/originals/reply.pdf",),
        )
        db.execute("INSERT INTO comment_file_originals VALUES ('reply-asset','main','p','reply',0)")
    with pytest.raises(RuntimeError, match="Private comment file links must be retained"):
        command.downgrade(config, predecessor)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (ORIGINALS,)
        assert db.execute("SELECT * FROM comment_scene_commits").fetchall() == commits
        assert db.execute("SELECT * FROM comment_file_originals ORDER BY asset_id").fetchall() == [
            ("asset", "main", "p", "pin", 0),
            ("reply-asset", "main", "p", "reply", 0),
        ]
        # A pre-0065 writer deletes only the message. Database revocation must be
        # atomic with that delete, even without the new application's UPDATE.
        db.execute("SAVEPOINT legacy_reply_delete")
        db.execute("DELETE FROM comment_messages WHERE id='reply'")
        assert db.execute(
            "SELECT project_id,message_id FROM comment_file_originals WHERE asset_id='reply-asset'"
        ).fetchone() == (None, None)
        db.execute("ROLLBACK TO legacy_reply_delete")
        db.execute("RELEASE legacy_reply_delete")
        assert db.execute(
            "SELECT project_id,message_id FROM comment_file_originals WHERE asset_id='reply-asset'"
        ).fetchone() == ("p", "reply")
        db.execute("DELETE FROM comment_pins WHERE id='pin'")
        assert db.execute(
            "SELECT project_id,message_id FROM comment_file_originals ORDER BY asset_id"
        ).fetchall() == [("p", None), ("p", None)]
        db.execute("DELETE FROM projects WHERE id='p'")
        assert db.execute(
            "SELECT project_id,message_id FROM comment_file_originals ORDER BY asset_id"
        ).fetchall() == [(None, None), (None, None)]
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
