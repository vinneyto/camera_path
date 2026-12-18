import sqlite3
from contextlib import closing
from pathlib import Path

import pytest
from alembic.config import Config
from alembic.script import ScriptDirectory

from alembic import command
from camera_path.config import settings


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
