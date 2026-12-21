import sqlite3
from contextlib import closing

import pytest
from alembic.script import ScriptDirectory
from test_comment_scene_diff_migration import TABLES, migration_config, table_rows

from alembic import command

ORIGINALS = "20261221_0065"
PREDECESSOR = "20261221_0064"
PRIOR = "20261220_0063"
RETAINED = (*TABLES, "comment_submissions", "comment_scene_diffs")


def insert_file(db, asset_id, name, fmt, key):
    db.execute(
        "INSERT INTO library_assets (id,name,format,object_key,size_bytes,status,created_at) "
        "VALUES (?,?,?,?,45,'ready','2026-12-20')",
        (asset_id, name, fmt, key),
    )
    db.execute(
        "INSERT INTO library_asset_files (asset_id,id,position,is_primary,object_key,"
        "format,size_bytes,sha256) VALUES (?,'main',0,1,?,?,45,'same-digest')",
        (asset_id, key, fmt),
    )


def test_originals_revision_preserves_populated_scene_diffs_and_media(tmp_path, monkeypatch):
    path = tmp_path / "originals.sqlite3"
    config = migration_config(monkeypatch, path)
    script = ScriptDirectory.from_config(config)
    (head,) = script.get_heads()
    ancestry = {rev.revision for rev in script.iterate_revisions(head, "base")}
    assert ORIGINALS in ancestry
    assert "20261220_0064" not in ancestry
    assert script.get_revision(ORIGINALS).down_revision == PREDECESSOR
    assert script.get_revision(PREDECESSOR).down_revision == PRIOR
    command.upgrade(config, PREDECESSOR)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("INSERT INTO projects (id,name,revision) VALUES ('p','example',9)")
        db.execute(
            "INSERT INTO comment_pins (id,project_id,position_x,position_y,position_z) "
            "VALUES ('pin','p',0,0,0), ('applied','p',1,2,3)"
        )
        db.execute(
            "INSERT INTO comment_messages (id,pin_id,text) "
            "VALUES ('pin','pin','Initial'), ('applied','applied','Applied note')"
        )
        db.execute("INSERT INTO comment_submissions VALUES ('p','client','digest','pin',0)")
        db.execute(
            "INSERT INTO comment_scene_diffs VALUES ('pin',3,?,NULL,NULL), ('applied',2,'[]',7,8)",
            ('[{"op":"delete_model","object_id":"53d095fe-aa20-4a90-b35b-3b1e3be80f9e"}]',),
        )
        insert_file(db, "shot", "Prior PNG", "png", "_comment_annotations/previous.png")
        db.execute("INSERT INTO comment_annotations VALUES ('shot','p','pin','pin','{}')")
        db.execute("INSERT INTO comment_message_attachments VALUES ('pin','shot')")
        baseline = table_rows(db, RETAINED)

    for revision in (ORIGINALS, PREDECESSOR, ORIGINALS):
        if revision == PREDECESSOR:
            command.downgrade(config, revision)
        else:
            command.upgrade(config, revision)
        with closing(sqlite3.connect(path)) as db:
            assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (revision,)
            assert table_rows(db, RETAINED) == baseline
            assert db.execute("PRAGMA foreign_key_check").fetchall() == []
            schema = db.execute(
                "SELECT name FROM sqlite_schema WHERE name IN "
                "('comment_file_originals', 'revoke_originals_on_comment_message_delete')"
                " ORDER BY name"
            ).fetchall()
            assert schema == (
                [("comment_file_originals",), ("revoke_originals_on_comment_message_delete",)]
                if revision == ORIGINALS
                else []
            )

    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        insert_file(db, "asset", "Example.pdf", "pdf", "_comment_annotations/originals/private.pdf")
        with pytest.raises(sqlite3.IntegrityError):
            db.execute("INSERT INTO comment_file_originals VALUES ('asset','bad','p','pin',0)")
        db.execute("INSERT INTO comment_file_originals VALUES ('asset','main','p','pin',0)")
        db.execute("INSERT INTO comment_messages (id,pin_id,text) VALUES ('reply','pin','Reply')")
        insert_file(
            db, "reply-asset", "Reply.pdf", "pdf", "_comment_annotations/originals/reply.pdf"
        )
        db.execute("INSERT INTO comment_file_originals VALUES ('reply-asset','main','p','reply',0)")
        populated = table_rows(db, (*RETAINED, "comment_file_originals", "alembic_version"))

    with pytest.raises(RuntimeError, match="Private comment file links must be retained"):
        command.downgrade(config, PREDECESSOR)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        assert table_rows(db, (*RETAINED, "comment_file_originals", "alembic_version")) == populated
        links = "SELECT project_id,message_id FROM comment_file_originals"
        # The old writer only deletes the reply. Its delete and the trigger's
        # revocation must roll back together, without changing pin-level retention.
        db.execute("SAVEPOINT legacy_reply_delete")
        db.execute("DELETE FROM comment_messages WHERE id='reply'")
        assert db.execute(links + " WHERE asset_id='reply-asset'").fetchone() == (None, None)
        db.execute("ROLLBACK TO legacy_reply_delete")
        db.execute("RELEASE legacy_reply_delete")
        assert db.execute(links + " WHERE asset_id='reply-asset'").fetchone() == ("p", "reply")
        db.execute("DELETE FROM comment_pins WHERE id='pin'")
        assert db.execute(links + " ORDER BY asset_id").fetchall() == [("p", None), ("p", None)]
        assert db.execute("SELECT pin_id FROM comment_scene_diffs").fetchall() == [("applied",)]
        db.execute("DELETE FROM projects WHERE id='p'")
        assert db.execute(links + " ORDER BY asset_id").fetchall() == [(None, None), (None, None)]
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
    # Revoked rows still protect private blob ownership until storage reaps them.
    with pytest.raises(RuntimeError, match="Private comment file links must be retained"):
        command.downgrade(config, PREDECESSOR)
