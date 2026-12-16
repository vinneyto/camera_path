import sqlite3
from contextlib import closing
from pathlib import Path

import pytest
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import create_engine, inspect

from alembic import command
from camera_path.config import settings

PRIOR = "20261213_0045"
THREADS = "20261214_0046"
WORKFLOW = "20261215_0047"
SCENE_OBJECT = "20261215_0048"
MARKER_CONVERSIONS = "20261215_0049"


@pytest.fixture
def migration_config():
    # Do not let Alembic's CLI logging config reset pytest capture or disable
    # application loggers when migrations run inside this test process.
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).resolve().parents[1] / "alembic"))
    return config


def test_backfill_existing_pins_and_preserve_first_note_on_roundtrip(
    tmp_path, monkeypatch, migration_config
):
    path = tmp_path / "comments.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{path}")
    config = migration_config
    scripts = ScriptDirectory.from_config(config)
    heads = scripts.get_heads()
    assert len(heads) == 1
    assert MARKER_CONVERSIONS in {
        script.revision for script in scripts.iterate_revisions(heads[0], "base")
    }
    command.upgrade(config, PRIOR)

    def tables(connection):
        return {
            name
            for (name,) in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }

    with closing(sqlite3.connect(path)) as connection, connection:
        baseline = tables(connection)
        connection.executemany(
            "INSERT INTO projects (id,name,revision) VALUES (?,?,7)", [("A", "A"), ("B", "B")]
        )
        pins = [("pin-a", "A", 1, 2, 3, "Legacy A"), ("pin-b", "B", 4, 5, 6, "Legacy B")]
        connection.executemany("INSERT INTO comment_pins VALUES (?,?,?,?,?,?)", pins)

    for _ in range(2):
        command.upgrade(config, THREADS)
        with closing(sqlite3.connect(path)) as connection, connection:
            assert tables(connection) - baseline == {"comment_messages", "comment_submissions"}
            assert [
                col[1] for col in connection.execute("PRAGMA table_info(comment_messages)")
            ] == [
                "sequence",
                "id",
                "pin_id",
                "text",
                "created_at",
                "edited_at",
            ]
            assert connection.execute(
                "SELECT id, pin_id, text, created_at, edited_at "
                "FROM comment_messages ORDER BY pin_id"
            ).fetchall() == [(pin[0], pin[0], pin[-1], None, None) for pin in pins]
            assert connection.execute(
                "SELECT id, revision FROM projects ORDER BY id"
            ).fetchall() == [("A", 7), ("B", 7)]
            assert connection.execute("SELECT * FROM comment_submissions").fetchall() == []
            connection.execute("UPDATE comment_pins SET text = 'Edited A' WHERE id = 'pin-a'")
            connection.execute(
                "UPDATE comment_messages SET text = 'Edited A', edited_at = 99 WHERE id = 'pin-a'"
            )
            connection.execute(
                "INSERT INTO comment_messages (id, pin_id, text, created_at) "
                "VALUES ('reply', 'pin-a', 'Private reply', 100)"
            )
            connection.execute(
                "INSERT INTO comment_submissions VALUES ('A','client','hash','reply',7)"
            )
            assert connection.execute("PRAGMA foreign_key_check").fetchall() == []
        command.downgrade(config, PRIOR)
        pins[0] = (*pins[0][:-1], "Edited A")
        with closing(sqlite3.connect(path)) as connection:
            assert tables(connection) == baseline
            assert connection.execute("SELECT * FROM comment_pins ORDER BY id").fetchall() == pins
            assert connection.execute("SELECT version_num FROM alembic_version").fetchall() == [
                (PRIOR,)
            ]


def test_workflow_upgrade_and_round_trip_keep_legacy_history(
    tmp_path, monkeypatch, migration_config
):
    path = tmp_path / "workflow.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{path}")
    command.upgrade(migration_config, THREADS)
    with closing(sqlite3.connect(path)) as connection, connection:
        connection.execute("INSERT INTO projects (id,name,revision) VALUES ('p','p',7)")
        connection.execute("INSERT INTO comment_pins VALUES ('pin','p',1,2,3,'Public')")
        connection.executemany(
            "INSERT INTO comment_messages (id,pin_id,text) VALUES (?,'pin',?)",
            [("pin", "Public"), ("reply", "Old private reply")],
        )
        connection.execute("INSERT INTO comment_submissions VALUES ('p','client','hash','reply',7)")

    for _ in range(2):
        command.upgrade(migration_config, WORKFLOW)
        with closing(sqlite3.connect(path)) as connection, connection:
            assert connection.execute("SELECT status FROM comment_pins").fetchall() == [
                ("not_in_progress",),
            ]
            assert connection.execute(
                "SELECT id,text,is_solution FROM comment_messages ORDER BY sequence"
            ).fetchall() == [("pin", "Public", 0), ("reply", "Old private reply", 0)]
            assert connection.execute(
                "SELECT payload_hash FROM comment_submissions"
            ).fetchall() == [
                ("hash",),
            ]
            assert connection.execute("SELECT revision FROM projects").fetchall() == [(7,)]
            with pytest.raises(sqlite3.IntegrityError):
                connection.execute("UPDATE comment_pins SET status='unknown'")
            connection.execute("UPDATE comment_pins SET status='in_progress'")
            assert connection.execute("PRAGMA foreign_key_check").fetchall() == []
        command.downgrade(migration_config, THREADS)
        with closing(sqlite3.connect(path)) as connection:
            assert connection.execute("SELECT version_num FROM alembic_version").fetchall() == [
                (THREADS,),
            ]
            assert "status" not in {
                row[1] for row in connection.execute("PRAGMA table_info(comment_pins)")
            }
            assert "is_solution" not in {
                row[1] for row in connection.execute("PRAGMA table_info(comment_messages)")
            }


def test_scene_object_reference_migration_round_trips_without_losing_threads(
    tmp_path, monkeypatch, migration_config
):
    path = tmp_path / "pin-objects.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{path}")
    command.upgrade(migration_config, WORKFLOW)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("INSERT INTO projects (id,name,revision) VALUES ('p','p',7)")
        db.execute("INSERT INTO comment_pins VALUES ('pin','p',1,2,3,'Public','in_progress')")
        db.execute("INSERT INTO comment_messages (id,pin_id,text) VALUES ('pin','pin','Public')")
        db.execute("INSERT INTO comment_submissions VALUES ('p','client','hash','pin',7)")
        messages = db.execute("SELECT * FROM comment_messages").fetchall()
        receipts = db.execute("SELECT * FROM comment_submissions").fetchall()

    for _ in range(2):
        command.upgrade(migration_config, SCENE_OBJECT)
        engine = create_engine(f"sqlite:///{path}")
        try:
            fk = next(
                fk
                for fk in inspect(engine).get_foreign_keys("comment_pins")
                if fk["constrained_columns"] == ["scene_object_id"]
            )
            assert fk["options"]["ondelete"] == "SET NULL"
        finally:
            engine.dispose()
        with closing(sqlite3.connect(path)) as db, db:
            db.execute("PRAGMA foreign_keys=ON")
            assert db.execute("SELECT scene_object_id FROM comment_pins").fetchall() == [(None,)]
            assert any(
                row[2:5] == ("scene_objects", "scene_object_id", "id") and row[6] == "SET NULL"
                for row in db.execute("PRAGMA foreign_key_list(comment_pins)")
            )
            with pytest.raises(sqlite3.IntegrityError):
                db.execute("UPDATE comment_pins SET scene_object_id='missing'")
            with pytest.raises(sqlite3.IntegrityError):
                db.execute("UPDATE comment_pins SET status='unknown'")
            assert db.execute("PRAGMA foreign_key_check").fetchall() == []
        command.downgrade(migration_config, WORKFLOW)
        with closing(sqlite3.connect(path)) as db:
            assert db.execute("SELECT * FROM comment_pins").fetchall() == [
                ("pin", "p", 1, 2, 3, "Public", "in_progress"),
            ]
            assert db.execute("SELECT * FROM comment_messages").fetchall() == messages
            assert db.execute("SELECT * FROM comment_submissions").fetchall() == receipts
            assert db.execute("PRAGMA foreign_key_check").fetchall() == []

    # The preceding revision must still be able to remove its own status column.
    command.downgrade(migration_config, THREADS)
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT * FROM comment_pins").fetchall() == [
            ("pin", "p", 1, 2, 3, "Public"),
        ]
        assert db.execute("SELECT * FROM comment_submissions").fetchall() == receipts
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []


def test_conversion_migration_refuses_downgrade_with_archived_thread(
    tmp_path, monkeypatch, migration_config
):
    path = tmp_path / "marker-conversions.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{path}")
    command.upgrade(migration_config, SCENE_OBJECT)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("INSERT INTO projects (id,name,revision) VALUES ('p','p',7)")
        db.execute(
            "INSERT INTO comment_pins (id,project_id,position_x,position_y,position_z,text) "
            "VALUES ('note','p',1,2,3,'Existing note')"
        )
    command.upgrade(migration_config, MARKER_CONVERSIONS)
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute("SELECT text FROM comment_pins").fetchall() == [("Existing note",)]
        # Test the migration guard independently of the conversion service.
        db.execute("INSERT INTO archived_comment_threads (anchor_id,snapshot) VALUES ('a','{}')")
    with pytest.raises(RuntimeError, match="Restore raised comment threads"):
        command.downgrade(migration_config, SCENE_OBJECT)
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchall() == [
            (MARKER_CONVERSIONS,)
        ]
        assert db.execute("SELECT anchor_id FROM archived_comment_threads").fetchall() == [("a",)]
        assert db.execute("SELECT * FROM marker_conversions").fetchall() == []
        db.execute("DELETE FROM archived_comment_threads WHERE anchor_id='a'")
        db.execute("INSERT INTO marker_conversions VALUES ('p','receipt','digest',7)")
    with pytest.raises(RuntimeError, match="Conversion receipts must be retained"):
        command.downgrade(migration_config, SCENE_OBJECT)
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute("SELECT client_conversion_id FROM marker_conversions").fetchall() == [
            ("receipt",),
        ]
        db.execute("DELETE FROM marker_conversions WHERE project_id='p'")

    command.downgrade(migration_config, SCENE_OBJECT)
    command.upgrade(migration_config, MARKER_CONVERSIONS)
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchall() == [
            (MARKER_CONVERSIONS,)
        ]
        assert db.execute("SELECT revision FROM projects").fetchall() == [(7,)]
        assert db.execute("SELECT text FROM comment_pins").fetchall() == [("Existing note",)]
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []


def test_annotation_migration_preserves_receipts_and_refuses_public_downgrade(
    tmp_path, monkeypatch, migration_config
):
    previous, annotations = "20261216_0051", "20261216_0052"
    path = tmp_path / "comment-annotations.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{path}")
    scripts = ScriptDirectory.from_config(migration_config)
    assert scripts.get_revision(annotations).down_revision == previous
    assert len(scripts.get_heads()) == 1
    command.upgrade(migration_config, previous)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("INSERT INTO projects (id, name, revision) VALUES ('p','p',7), ('old','old',2)")
        db.execute(
            "INSERT INTO comment_pins (id,project_id,position_x,position_y,position_z,text) "
            "VALUES ('note','p',1,2,3,'Existing note')"
        )
        db.execute(
            "INSERT INTO comment_messages (id,pin_id,text) VALUES ('note','note','Existing note')"
        )
        db.execute("INSERT INTO comment_submissions VALUES ('p','request','old-digest','note',6)")
        messages = db.execute("SELECT * FROM comment_messages").fetchall()
        receipts = db.execute("SELECT * FROM comment_submissions").fetchall()
    command.upgrade(migration_config, annotations)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        db.execute(
            "INSERT INTO library_assets (id,name,format,object_key,size_bytes,status,created_at) "
            "VALUES ('asset','Screenshot','png','_comment_annotations/asset.png',1,'ready',"
            "'2026-12-16')"
        )
        db.execute("INSERT INTO comment_annotations VALUES ('asset','old','pin','message','{}')")
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
    with pytest.raises(RuntimeError, match="private comment annotation assets exist"):
        command.downgrade(migration_config, previous)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (annotations,)
        db.execute("DELETE FROM projects WHERE id='old'")
        assert db.execute("SELECT project_id FROM comment_annotations").fetchone() == (None,)
        db.execute("DELETE FROM library_assets WHERE id='asset'")
        assert db.execute("SELECT * FROM comment_annotations").fetchall() == []
    command.downgrade(migration_config, previous)
    command.upgrade(migration_config, annotations)
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT * FROM comment_messages").fetchall() == messages
        assert db.execute("SELECT * FROM comment_submissions").fetchall() == receipts
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
