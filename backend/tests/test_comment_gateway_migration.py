import asyncio
import json
import sqlite3
from contextlib import closing
from pathlib import Path
from uuid import uuid4

import pytest
import sqlalchemy as sa
from alembic.config import Config
from alembic.script import ScriptDirectory

from alembic import command
from camera_path.config import settings
from camera_path.persistence.comment_threads import CommentMessageRecord
from camera_path.persistence.migration_schema import _table_shape
from camera_path.persistence.records import CommentPinRecord
from camera_path.repositories import ProjectRepository
from camera_path.services.comment_pins import CommentPin
from camera_path.services.marker_conversions import CollapseAnchorMarker, MarkerConversions


def test_gateway_migration_keeps_v3_bytes_and_cp_comments_on_rollback(tmp_path, monkeypatch):
    previous, gateway, fence = "20261218_0058", "20261218_0059", "20261219_0060"
    database = tmp_path / "gateway.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{database}")
    cfg = Config()
    cfg.set_main_option("script_location", str(Path(__file__).resolve().parents[1] / "alembic"))
    scripts = ScriptDirectory.from_config(cfg)
    (head,) = scripts.get_heads()
    assert gateway in {m.revision for m in scripts.iterate_revisions(head, "base")}
    assert scripts.get_revision(gateway).down_revision == previous

    command.upgrade(cfg, previous)
    with closing(sqlite3.connect(database)) as conn, conn:
        conn.execute("INSERT INTO projects (id,name,revision) VALUES ('p','example',7)")
        conn.execute(
            "INSERT INTO comment_pins (id,project_id,position_x,position_y,position_z,text) "
            "VALUES ('pin','p',0,0,0,'Existing note')"
        )
        conn.execute("INSERT INTO comment_messages (id,pin_id,text) VALUES ('msg','pin','note')")
        conn.execute(
            "INSERT INTO comment_event_outbox VALUES "
            "('old','p','pin','msg',3,7,0,10,1,20,11,'owner@example.invalid','tag','run_id',?,?)",
            ("frozen\n v3 body Å", "running"),
        )
        before = conn.execute("SELECT * FROM comment_event_outbox").fetchall()

    command.upgrade(cfg, gateway)
    with closing(sqlite3.connect(database)) as conn, conn:
        assert conn.execute("SELECT * FROM comment_event_outbox").fetchall() == before
        conn.execute(
            "INSERT INTO comment_gateway_threads VALUES "
            "('pin','p','owner@example.invalid','dest','handle','cursor',23)"
        )
        conn.execute(
            "INSERT INTO comment_messages (id,pin_id,text,gateway_origin,gateway_order) "
            "VALUES ('original','pin','CP committed','camera-path.comment.v4:new',1),"
            "('reply','pin','Hermes reply','assistant:2',2)"
        )
        conn.execute(
            "INSERT INTO comment_event_outbox VALUES "
            "('new','p','pin','original',4,8,0,12,1,20,NULL,'owner@example.invalid',"
            "'dest',NULL,'CP committed',NULL)"
        )
        assert conn.execute("PRAGMA foreign_key_check").fetchall() == []

    command.upgrade(cfg, fence)
    with closing(sqlite3.connect(database)) as conn:
        assert conn.execute(
            "SELECT event_id,gateway_submit_pending FROM comment_event_outbox ORDER BY event_id"
        ).fetchall() == [("new", 1), ("old", 0)]
    with pytest.raises(RuntimeError, match="Resolve pending Gateway submissions"):
        command.downgrade(cfg, gateway)
    with closing(sqlite3.connect(database)) as conn, conn:
        assert conn.execute("SELECT version_num FROM alembic_version").fetchone() == (fence,)
        conn.execute(
            "UPDATE comment_event_outbox SET delivered_at_ms=21,gateway_submit_pending=0 "
            "WHERE event_id='new'"
        )  # Simulate a positively reconciled admission.
    command.downgrade(cfg, previous)
    with closing(sqlite3.connect(database)) as conn:
        assert conn.execute("SELECT * FROM comment_event_outbox").fetchall() == before
        assert conn.execute(
            "SELECT id,text FROM comment_messages ORDER BY sequence"
        ).fetchall() == [
            ("msg", "note"),
            ("original", "CP committed"),
        ]
    command.upgrade(cfg, gateway)
    with closing(sqlite3.connect(database)) as conn:
        assert conn.execute("SELECT * FROM comment_gateway_threads").fetchall() == []
        assert conn.execute("SELECT gateway_origin FROM comment_messages").fetchall() == [
            (None,),
            (None,),
        ]
        assert conn.execute("PRAGMA foreign_key_check").fetchall() == []


def test_suspension_migration_refuses_lossy_downgrade_and_cascades_true_deletion(
    tmp_path, monkeypatch
):
    database = tmp_path / "suspensions.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{database}")
    cfg = Config()
    cfg.set_main_option("script_location", str(Path(__file__).resolve().parents[1] / "alembic"))
    before, suspension = "20261219_0060", "20261219_0061"
    command.upgrade(cfg, before)
    with closing(sqlite3.connect(database)) as conn, conn:
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("INSERT INTO projects (id,name,revision) VALUES ('p','example',0)")
        conn.execute(
            "INSERT INTO comment_pins (id,project_id,position_x,position_y,position_z,text) "
            "VALUES ('pinned','p',0,0,0,'Keep this')"
        )
        conn.execute(
            "INSERT INTO comment_messages (id,pin_id,text,gateway_origin) "
            "VALUES ('pinned','pinned','Keep this','user:existing')"
        )
        for marker in ("pinned", "old-archive"):
            conn.execute(
                "INSERT INTO anchors (id,project_id,label,surface_position_x,surface_position_y,"
                "surface_position_z,surface_normal_x,surface_normal_y,surface_normal_z,"
                "lift,lift_axis) VALUES (?,'p','Anchor',0,0,0,0,1,0,1,'world_up')",
                (marker,),
            )
            conn.execute(
                "INSERT INTO archived_comment_threads (anchor_id,snapshot) VALUES (?, '{}')",
                (marker,),
            )
        conn.execute(
            "INSERT INTO comment_gateway_threads VALUES "
            "('pinned','p','owner','dest','handle','cursor',21)"
        )
        conn.execute(
            "INSERT INTO comment_event_outbox (event_id,project_id,pin_id,message_id,version,"
            "project_revision,has_annotation,created_at_ms,attempts,next_attempt_ms,"
            "publisher_username,hermes_destination,hermes_input,gateway_submit_pending) "
            "VALUES ('fenced','p','pinned','pinned',4,1,0,10,6,20,'owner','dest','frozen',1)"
        )
    command.upgrade(cfg, suspension)
    with closing(sqlite3.connect(database)) as conn, conn:
        conn.execute("PRAGMA foreign_keys=ON")
        assert conn.execute(
            "SELECT suspended_by_anchor_id,marker_epoch FROM comment_pins"
        ).fetchall() == [(None, 0)]
        assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
    # A reversible migration must copy the pin and its children in both directions.
    command.downgrade(cfg, before)
    with closing(sqlite3.connect(database)) as conn, conn:
        assert conn.execute("SELECT id,text FROM comment_pins").fetchall() == [
            ("pinned", "Keep this")
        ]
        assert conn.execute("SELECT id,gateway_origin FROM comment_messages").fetchall() == [
            ("pinned", "user:existing")
        ]
        assert conn.execute("SELECT handle,cursor FROM comment_gateway_threads").fetchall() == [
            ("handle", "cursor")
        ]
        assert conn.execute(
            "SELECT event_id,hermes_input,gateway_submit_pending FROM comment_event_outbox"
        ).fetchall() == [("fenced", "frozen", 1)]
        assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
    command.upgrade(cfg, suspension)
    with closing(sqlite3.connect(database)) as conn, conn:
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("UPDATE comment_pins SET suspended_by_anchor_id=id, marker_epoch=1")
    with pytest.raises(RuntimeError, match="Restore suspended comments"):
        command.downgrade(cfg, before)
    with closing(sqlite3.connect(database)) as conn, conn:
        conn.execute("PRAGMA foreign_keys=ON")
        assert conn.execute("SELECT version_num FROM alembic_version").fetchone() == (suspension,)
        assert conn.execute("SELECT handle,cursor FROM comment_gateway_threads").fetchone() == (
            "handle",
            "cursor",
        )
        conn.execute("DELETE FROM anchors WHERE id='pinned'")
        assert conn.execute("SELECT * FROM comment_pins").fetchall() == []
        assert conn.execute("SELECT * FROM comment_messages").fetchall() == []
        assert conn.execute("SELECT * FROM comment_gateway_threads").fetchall() == []
        assert conn.execute("SELECT * FROM comment_event_outbox").fetchall() == []
        assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
    command.downgrade(cfg, before)
    with closing(sqlite3.connect(database)) as conn:
        assert conn.execute(
            "SELECT anchor_id,snapshot FROM archived_comment_threads"
        ).fetchall() == [("old-archive", "{}")]
        assert conn.execute("PRAGMA foreign_key_check").fetchall() == []


def test_gateway_protocol_migration_does_not_rewrite_old_attempts_or_allow_v5_downgrade(
    tmp_path, monkeypatch
):
    database = tmp_path / "protocol.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{database}")
    cfg = Config()
    cfg.set_main_option("script_location", str(Path(__file__).resolve().parents[1] / "alembic"))
    prior, protocol = "20261219_0061", "20261219_0062"
    command.upgrade(cfg, prior)
    literal = '{"version":1,"text":"nested @ 雪","metadata":{"project_id":"wrong"}}'
    with closing(sqlite3.connect(database)) as conn, conn:
        conn.execute("INSERT INTO projects (id,name,revision) VALUES ('p','example',0)")
        conn.execute(
            "INSERT INTO comment_pins (id,project_id,position_x,position_y,position_z,text) "
            "VALUES ('pin','p',0,0,0,'Original'), ('unknown','p',1,2,3,?)", (literal,),
        )
        conn.execute(
            "INSERT INTO comment_messages (id,pin_id,text,author_kind,gateway_origin) VALUES "
            "('pin','pin','Original',NULL,NULL), ('v5','pin','Next',NULL,NULL), "
            "('off','pin',?,NULL,NULL), ('web','pin',?,NULL,'user:stock'), "
            "('agent','pin',?,'local_agent',NULL)", (literal, literal, literal),
        )
        conn.execute(
            "INSERT INTO comment_messages (id,pin_id,text,is_solution) "
            "VALUES ('unknown','unknown',?,0), ('unproved-solution','unknown',?,1)",
            (literal, literal),
        )
        conn.execute(
            "INSERT INTO comment_submissions VALUES ('p','offline-client','digest','off',0)"
        )
        conn.execute(
            "INSERT INTO comment_event_outbox (event_id,project_id,pin_id,message_id,version,"
            "project_revision,has_annotation,created_at_ms,attempts,next_attempt_ms,"
            "publisher_username,hermes_destination,hermes_input,gateway_submit_pending) "
            "VALUES ('v4','p','pin','pin',4,1,0,10,6,20,'owner','dest',?,1)",
            ("Old exact text @\\u0040 雪\n",),
        )
        conn.execute(
            "INSERT INTO anchors (id,project_id,label,surface_position_x,surface_position_y,"
            "surface_position_z,surface_normal_x,surface_normal_y,surface_normal_z,lift,lift_axis) "
            "VALUES ('archive','p','Old archive',0,0,0,0,1,0,1,'world_up')"
        )
        snapshot = {"base": [0, 0, 0], "status": "not_in_progress", "text": literal, "messages": [
            {"id": "archive", "text": literal, "created_at": 10,
             "edited_at": None, "is_solution": False},
            {"id": "archive-agent", "text": literal, "created_at": 11,
             "edited_at": None, "is_solution": False, "author_kind": "local_agent"},
        ]}
        conn.execute("INSERT INTO archived_comment_threads (anchor_id,snapshot) VALUES (?,?)",
                     ("archive", json.dumps(snapshot)))
        before = conn.execute("SELECT * FROM comment_event_outbox").fetchall()
    command.upgrade(cfg, protocol)
    engine = sa.create_engine(f"sqlite:///{database}")
    with engine.connect() as conn:
        for record in (CommentPinRecord, CommentMessageRecord):
            expected = record.__table__
            actual = sa.Table(expected.name, sa.MetaData(), autoload_with=conn, resolve_fks=False)
            assert _table_shape(actual, conn.dialect) == _table_shape(expected, conn.dialect)
            assert {(i.name, tuple(i.columns.keys()), i.unique) for i in actual.indexes} == {
                (i.name, tuple(i.columns.keys()), i.unique) for i in expected.indexes
            }
    engine.dispose()
    command.downgrade(cfg, prior)  # No v5 work yet; schema and old attempts survive unchanged.
    archive_query = "SELECT snapshot FROM archived_comment_threads WHERE anchor_id='archive'"
    with closing(sqlite3.connect(database)) as conn:
        assert json.loads(conn.execute(archive_query).fetchone()[0]) == snapshot
        assert conn.execute("SELECT text FROM comment_pins ORDER BY id").fetchall() == [
            ("Original",), (literal,),
        ]
    command.upgrade(cfg, protocol)
    with closing(sqlite3.connect(database)) as conn, conn:
        assert conn.execute("SELECT * FROM comment_event_outbox").fetchall() == before
        rows = conn.execute("SELECT id,document FROM comment_messages")
        documents = {id_: json.loads(raw) for id_, raw in rows}
        scope = {"source": "camera_path", "project_id": "p", "thread_id": "pin"}
        assert documents["pin"] == {"version": 1, "text": "Original", "metadata": scope}
        assert documents["off"] == {"version": 1, "text": literal, "metadata": scope}
        assert documents["unknown"] == documents["unproved-solution"] == documents["web"] == {
            "version": 1, "text": literal, "metadata": {},
        }
        assert documents["agent"] == documents["web"]
        scoped = conn.execute(
            "SELECT p.project_id,m.pin_id FROM comment_messages m "
            "JOIN comment_pins p ON p.id=m.pin_id WHERE m.id='unknown'"
        ).fetchone()
        assert scoped == ("p", "unknown")
        archived = json.loads(conn.execute(archive_query).fetchone()[0])
        assert "text" not in archived and "text" not in archived["messages"][0]
        assert archived["messages"][0]["document"] == documents["unknown"]
        assert archived["messages"][1]["document"]["metadata"] == {}
        # A newly verified legacy editor pin has no receipt the old schema could retain.
        verified = {**documents["unknown"], "metadata": {**scope, "thread_id": "unknown"}}
        conn.execute("UPDATE comment_messages SET document=? WHERE id='unknown'",
                     (json.dumps(verified),))
    with pytest.raises(RuntimeError, match="Cannot downgrade without losing comment document"):
        command.downgrade(cfg, prior)
    with closing(sqlite3.connect(database)) as conn, conn:
        preserved = conn.execute(
            "SELECT document FROM comment_messages WHERE id='unknown'"
        ).fetchone()[0]
        assert json.loads(preserved) == verified
        assert conn.execute("SELECT * FROM comment_event_outbox").fetchall() == before
        conn.execute("UPDATE comment_messages SET document=? WHERE id='unknown'",
                     (json.dumps(documents["unknown"]),))
        conn.execute("UPDATE comment_messages SET document=json_set(document, "
                     "'$.metadata.future', 'opaque') WHERE id='off'")
    with pytest.raises(RuntimeError, match="Cannot downgrade without losing comment document"):
        command.downgrade(cfg, prior)
    with closing(sqlite3.connect(database)) as conn, conn:
        assert conn.execute("SELECT version_num FROM alembic_version").fetchone() == (protocol,)
        assert "text" not in [r[1] for r in conn.execute("PRAGMA table_info(comment_messages)")]
        assert conn.execute("SELECT json_extract(document, '$.metadata.future') "
                            "FROM comment_messages WHERE id='off'").fetchone() == ("opaque",)
        conn.execute(
            "INSERT INTO comment_event_outbox (event_id,project_id,pin_id,message_id,version,"
            "project_revision,has_annotation,created_at_ms,attempts,next_attempt_ms,"
            "publisher_username,hermes_destination,hermes_input,delivered_at_ms) "
            "VALUES ('v5','p','pin','v5',5,2,0,11,1,20,'owner','dest','Next',12)"
        )
        after = conn.execute("SELECT * FROM comment_event_outbox").fetchall()
    # Even ACKed v5 may still be awaiting the model result/projection.
    with pytest.raises(RuntimeError, match="Cannot downgrade with Gateway v5 events"):
        command.downgrade(cfg, "20261218_0058")
    with closing(sqlite3.connect(database)) as conn:
        assert conn.execute("SELECT version_num FROM alembic_version").fetchone() == (protocol,)
        assert conn.execute("SELECT * FROM comment_event_outbox").fetchall() == after
        assert conn.execute("SELECT json_extract(document, '$.text') FROM comment_messages "
                            "WHERE id='off'").fetchone() == (
            literal,
        )
        assert conn.execute("PRAGMA foreign_key_check").fetchall() == []

    async def restore_pre_0061_archive():
        repository = ProjectRepository(f"sqlite+aiosqlite:///{database}")
        try:
            marker, _ = await MarkerConversions(repository).convert(
                "p", 0, CollapseAnchorMarker(
                    destination="comment", marker_id="archive", client_conversion_id=uuid4(),
                ), actor="owner",
            )
            assert isinstance(marker.marker, CommentPin) and marker.marker.text == literal
        finally:
            await repository.close()

    asyncio.run(restore_pre_0061_archive())
    with closing(sqlite3.connect(database)) as conn:
        restored = conn.execute(
            "SELECT document,author_kind FROM comment_messages WHERE pin_id='archive' "
            "ORDER BY sequence"
        ).fetchall()
        assert [(json.loads(doc), author) for doc, author in restored] == [
            (archived["messages"][0]["document"], None),
            (archived["messages"][1]["document"], "local_agent"),
        ]
        assert conn.execute("SELECT * FROM comment_event_outbox").fetchall() == after
        assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
