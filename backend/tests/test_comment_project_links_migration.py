import sqlite3
from contextlib import closing

import pytest
from alembic.autogenerate import compare_metadata
from alembic.migration import MigrationContext
from alembic.script import ScriptDirectory
from sqlalchemy import create_engine, event
from sqlalchemy.engine import Engine
from sqlalchemy.exc import OperationalError
from test_comment_files_migration import insert_file
from test_comment_scene_diff_migration import migration_config, table_rows

from alembic import command
from camera_path.persistence.records import Base

PRIOR = "20261222_0067"
LINKS = "20261222_0068"
TABLE = "comment_project_links"
INDEX = "ix_comment_project_links_project_id"
STAMP = "SELECT version_num FROM alembic_version"
SCHEMA = "SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY name"


def test_link_migration_is_additive_atomic_and_refuses_data_loss(tmp_path, monkeypatch):
    path = tmp_path / "links.sqlite3"
    config = migration_config(monkeypatch, path)
    script = ScriptDirectory.from_config(config)
    (head,) = script.get_heads()
    assert LINKS in {rev.revision for rev in script.iterate_revisions(head, "base")}
    assert script.get_revision(LINKS).down_revision == PRIOR
    command.upgrade(config, PRIOR)
    retained = (
        "projects",
        "comment_pins",
        "comment_messages",
        "comment_submissions",
        "comment_annotations",
        "comment_message_attachments",
        "comment_file_originals",
        "library_assets",
        "library_asset_files",
    )
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        db.execute(
            "INSERT INTO projects (id,name,revision) "
            "VALUES ('source','Source',4),('target','Target',0)"
        )
        db.execute(
            "INSERT INTO comment_pins (id,project_id,position_x,position_y,position_z) "
            "VALUES ('p','source',1,2,3)"
        )
        db.execute("INSERT INTO comment_messages (id,pin_id,text) VALUES ('p','p','Legacy')")
        db.execute("INSERT INTO comment_submissions VALUES ('source','legacy','hash','p',3)")
        insert_file(db, "shot", "Existing PNG", "png", "_comment_annotations/previous.png")
        db.execute("INSERT INTO comment_annotations VALUES ('shot','source','p','p','{}')")
        db.execute("INSERT INTO comment_message_attachments VALUES ('p','shot')")
        insert_file(db, "pdf", "Existing PDF", "pdf", "_comment_annotations/originals/previous.pdf")
        db.execute("INSERT INTO comment_file_originals VALUES ('pdf','main','source','p',0)")
        baseline = table_rows(db, retained)
        db.execute(f"CREATE INDEX {INDEX} ON projects (name)")
        schema = db.execute(SCHEMA).fetchall()
    with pytest.raises(OperationalError, match=f"index {INDEX} already exists"):
        command.upgrade(config, LINKS)
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute(STAMP).fetchone() == (PRIOR,)
        assert db.execute(SCHEMA).fetchall() == schema
        db.execute(f"DROP INDEX {INDEX}")
    command.upgrade(config, LINKS)

    engine = create_engine(f"sqlite:///{path}")
    try:
        with engine.connect() as orm:
            context = MigrationContext.configure(
                orm,
                opts={
                    "include_object": lambda obj, name, kind, reflected, other: (
                        name == TABLE if kind == "table" else obj.table.name == TABLE
                    ),
                },
            )
            assert compare_metadata(context, Base.metadata) == []
    finally:
        engine.dispose()

    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        assert table_rows(db, retained) == baseline
        assert db.execute(f"SELECT * FROM {TABLE}").fetchall() == []
        with pytest.raises(sqlite3.IntegrityError, match="FOREIGN KEY"):
            db.execute(f"INSERT INTO {TABLE} VALUES ('p','missing')")
        db.execute(f"INSERT INTO {TABLE} VALUES ('p','target')")
    with pytest.raises(RuntimeError, match="Remove saved comment project links"):
        command.downgrade(config, PRIOR)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        assert db.execute(STAMP).fetchone() == (LINKS,)
        assert table_rows(db, retained) == baseline
        assert db.execute(f"SELECT * FROM {TABLE}").fetchall() == [("p", "target")]
        db.execute("SAVEPOINT target_deleted")
        db.execute("DELETE FROM projects WHERE id='target'")
        assert db.execute(f"SELECT * FROM {TABLE}").fetchall() == []
        assert db.execute("SELECT text FROM comment_messages WHERE id='p'").fetchone() == (
            "Legacy",
        )
        db.execute("ROLLBACK TO target_deleted")
        db.execute("RELEASE target_deleted")
        db.execute(f"DELETE FROM {TABLE}")
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
    checked = False

    def try_other_writer(conn, cursor, statement, params, context, executemany):
        nonlocal checked
        if statement == f"SELECT 1 FROM {TABLE} LIMIT 1":
            with (
                closing(sqlite3.connect(path, timeout=0)) as writer,
                pytest.raises(sqlite3.OperationalError, match="database is locked"),
            ):
                writer.execute("BEGIN IMMEDIATE")
            checked = True

    event.listen(Engine, "before_cursor_execute", try_other_writer)
    try:
        command.downgrade(config, PRIOR)
    finally:
        event.remove(Engine, "before_cursor_execute", try_other_writer)
    assert checked
    with closing(sqlite3.connect(path)) as db:
        assert db.execute(STAMP).fetchone() == (PRIOR,)
        assert table_rows(db, retained) == baseline
        assert db.execute("SELECT name FROM sqlite_schema WHERE name=?", (TABLE,)).fetchall() == []
