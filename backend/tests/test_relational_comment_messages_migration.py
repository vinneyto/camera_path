import asyncio
import json
import sqlite3
from contextlib import closing
from pathlib import Path
from uuid import UUID, uuid4

import pytest
from alembic.config import Config

from alembic import command
from camera_path.config import settings
from camera_path.repositories import ProjectRepository
from camera_path.services.auth import EditorPrincipal
from camera_path.services.comment_pins import CommentPins, CommentPinUpdate
from camera_path.services.comment_threads import CommentThreads
from camera_path.services.marker_conversions import CollapseAnchorMarker, MarkerConversions

PREVIOUS = "20261220_0062"
RELATIONAL = "20261220_0063"
REPLAY = {
    "version": 1,
    "css_width": 2.0,
    "css_height": 3.0,
    "raster_width": 2,
    "raster_height": 3,
    "view_matrix": [1.0] * 16,
    "projection_matrix": [2.0] * 16,
    "ndc_depth": "minus_one_to_one",
    "strokes": [{"color": "#445566", "width_css_px": 1.0, "points": [[0.0, 0.0]]}],
}


def test_populated_relational_upgrade_roundtrip_and_restore(tmp_path, monkeypatch):
    path = tmp_path / "relational.sqlite3"
    url = f"sqlite+aiosqlite:///{path}"
    monkeypatch.setattr(settings, "database_url", url)
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).resolve().parents[1] / "alembic"))
    command.upgrade(config, PREVIOUS)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("INSERT INTO projects (id,name,revision) VALUES ('p','example',7)")
        db.execute(
            "INSERT INTO editors (id,username,password_hash,credential_version) "
            "VALUES ('editor','editor@example.test','fixture','old-version')"
        )
        db.execute(
            "INSERT INTO linked_identities (editor_id,provider,external_user_id,verified_at) "
            "VALUES ('editor','telegram','42',12)"
        )
        for anchor in ("suspended", "archive-only"):
            db.execute(
                "INSERT INTO anchors (id,project_id,label,surface_position_x,surface_position_y,"
                "surface_position_z,surface_normal_x,surface_normal_y,surface_normal_z,"
                "lift,lift_axis) "
                "VALUES (?,'p','Raised',1,2,3,0,1,0,1,'world_up')",
                (anchor,),
            )
            snapshot = {
                "base": [1, 2, 3],
                "text": "Old first",
                "status": "in_progress",
                "messages": [
                    {
                        "id": anchor,
                        "text": "Old first",
                        "created_at": 10,
                        "edited_at": 11,
                        "is_solution": False,
                    }
                ],
            }
            db.execute(
                "INSERT INTO archived_comment_threads (anchor_id,snapshot) VALUES (?,?)",
                (anchor, json.dumps(snapshot)),
            )
        db.execute(
            "INSERT INTO comment_pins (id,project_id,position_x,position_y,position_z,text,status,"
            "suspended_by_anchor_id) VALUES "
            "('active','p',1,2,3,'Initial','done',NULL),"
            "('suspended','p',1,2,3,'Old first','in_progress','suspended')"
        )
        db.execute(
            "INSERT INTO comment_messages "
            "(sequence,id,pin_id,text,created_at,edited_at,is_solution,author_kind,"
            "display_sequence) "
            "VALUES (1,'active','active','Initial',NULL,NULL,0,NULL,NULL),"
            "(2,'reply-a','active','First inserted',200,201,0,NULL,5),"
            "(3,'solution','active','Explicit solution',300,NULL,1,'local_agent',NULL),"
            "(4,'suspended','suspended','Old first',10,11,0,NULL,NULL),"
            "(5,'reply-b','active','First displayed',500,NULL,0,'local_agent',2)"
        )
        db.execute(
            "INSERT INTO comment_submissions VALUES ('p','request','old-digest','reply-a',6)"
        )
        for marker in ("suspended", "archive-only", "previously-deleted"):
            key = f"_comment_annotations/{marker}.png"
            db.execute(
                "INSERT INTO library_assets (id,name,format,object_key,size_bytes,status,"
                "created_at) "
                "VALUES (?,'Screenshot','png',?,9,'ready','2026-12-16')",
                (marker, key),
            )
            db.execute(
                "INSERT INTO library_asset_files "
                "(asset_id,id,position,is_primary,object_key,format,size_bytes,sha256) "
                "VALUES (?,'main',0,1,?,'png',9,'old-checksum')",
                (marker, key),
            )
            db.execute(
                "INSERT INTO comment_annotations VALUES (?,'p',?,?,?)",
                (marker, marker, marker, json.dumps(REPLAY)),
            )
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
        # Compare predecessor shapes and entire row payloads, including snapshot and checksum.
        baseline = {
            table: db.execute(f"SELECT * FROM {table} ORDER BY 1").fetchall()
            for table in (
                "comment_pins",
                "comment_messages",
                "archived_comment_threads",
                "comment_submissions",
                "comment_annotations",
                "library_asset_files",
                "linked_identities",
                "editors",
            )
        }

    for _ in range(2):
        command.upgrade(config, RELATIONAL)
        with closing(sqlite3.connect(path)) as db, db:
            db.execute("PRAGMA foreign_keys=ON")
            assert "text" not in {row[1] for row in db.execute("PRAGMA table_info(comment_pins)")}
            (user_id,) = db.execute("SELECT user_id FROM editors").fetchone()
            assert str(UUID(user_id)) == user_id
            assert db.execute("SELECT DISTINCT author_id FROM comment_messages").fetchall() == [
                (None,)
            ]
            assert db.execute("SELECT * FROM comment_message_attachments").fetchall() == [
                ("suspended", "suspended")
            ]
            with pytest.raises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO comment_message_attachments VALUES ('suspended','archive-only')"
                )
            with pytest.raises(sqlite3.IntegrityError):
                db.execute(
                    "INSERT INTO comment_message_attachments VALUES ('missing','archive-only')"
                )
            assert db.execute("PRAGMA foreign_key_check").fetchall() == []
        command.downgrade(config, PREVIOUS)
        with closing(sqlite3.connect(path)) as db, db:
            for table, rows in baseline.items():
                assert db.execute(f"SELECT * FROM {table} ORDER BY 1").fetchall() == rows
            assert db.execute("PRAGMA foreign_key_check").fetchall() == []

    command.upgrade(config, RELATIONAL)
    with closing(sqlite3.connect(path)) as db:
        (user_id,) = db.execute("SELECT user_id FROM editors").fetchone()

    # Exercise current services on the current schema after establishing 0063's exact shape above.
    command.upgrade(config, "head")

    async def verify_services():
        repo = ProjectRepository(url)
        try:
            threads = CommentThreads(repo, None)  # Reads need metadata but no object store.
            active, revision = await threads.get("p", "active")
            assert revision == 7 and active.pin.text == "Initial" and active.pin.status == "done"
            assert [
                (m.id, m.created_at, m.edited_at, m.is_solution, m.author_id)
                for m in active.messages
            ] == [
                ("active", None, None, False, None),
                ("reply-b", 500, None, False, None),
                ("solution", 300, None, True, None),
                ("reply-a", 200, 201, False, None),
            ]
            assert active.messages[2].author_kind == "local_agent"
            pins = CommentPins(repo)
            assert (await pins.list("p"))[0] == [active.pin]
            updated, revision = await pins.update(
                "p", "active", revision, CommentPinUpdate(text="Edited")
            )
            after, _ = await threads.get("p", "active")
            assert after.pin == updated and after.messages[0].text == "Edited"
            assert after.messages[0].author_id is None and after.messages[1:] == active.messages[1:]
            actor = EditorPrincipal(user_id, "editor@example.test", "session")
            for marker in ("suspended", "archive-only"):
                with pytest.raises(KeyError):
                    await threads.get("p", marker)
                receipt, revision = await MarkerConversions(repo).convert(
                    "p",
                    revision,
                    CollapseAnchorMarker(
                        client_conversion_id=uuid4(), marker_id=marker, destination="comment"
                    ),
                    actor=actor,
                )
                restored, _ = await threads.get("p", marker)
                assert restored.pin == receipt.marker and restored.pin.status == "in_progress"
                (message,) = restored.messages
                assert (
                    message.id,
                    message.text,
                    message.created_at,
                    message.edited_at,
                    message.author_id,
                ) == (marker, "Old first", 10, 11, None)
                (attachment,) = message.attachments
                assert attachment.kind == "screenshot" and attachment.library_asset_id == marker
        finally:
            await repo.close()

    asyncio.run(verify_services())
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        assert db.execute(
            "SELECT sha256 FROM library_asset_files WHERE asset_id='suspended'"
        ).fetchone() == ("old-checksum",)
        db.execute("DELETE FROM comment_pins WHERE id='suspended'")
        assert db.execute("SELECT * FROM comment_message_attachments").fetchall() == [
            ("archive-only", "archive-only")
        ]
        assert db.execute(
            "SELECT asset_id FROM comment_annotations WHERE asset_id='suspended'"
        ).fetchone() == ("suspended",)
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
        db.execute("UPDATE comment_messages SET author_id = ? WHERE id = 'active'", (user_id,))
    command.downgrade(config, RELATIONAL)
    with pytest.raises(RuntimeError, match="Comment author IDs must be retained"):
        command.downgrade(config, PREVIOUS)
