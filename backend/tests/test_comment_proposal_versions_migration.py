import sqlite3
from contextlib import closing

import pytest
from alembic.script import ScriptDirectory
from test_comment_scene_diff_migration import migration_config

from alembic import command

PRIOR = "20261225_0069"
REVISION = "20261225_0070"


def test_proposal_activity_migration_is_additive_and_history_safe(tmp_path, monkeypatch):
    path = tmp_path / "proposal.sqlite3"
    config = migration_config(monkeypatch, path)
    scripts = ScriptDirectory.from_config(config)
    (head,) = scripts.get_heads()
    assert scripts.get_revision(REVISION) in list(scripts.iterate_revisions(head, PRIOR))
    command.upgrade(config, PRIOR)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("INSERT INTO projects(id,name,revision) VALUES ('p','Project',4)")
        db.execute(
            "INSERT INTO comment_pins(id,project_id,position_x,position_y,position_z) "
            "VALUES ('note','p',0,0,0)"
        )
        db.execute("INSERT INTO comment_messages(id,pin_id,text) VALUES ('note','note','Existing')")
        db.execute(
            "INSERT INTO comment_scene_diffs(pin_id,revision,operations) VALUES ('note',1,'[]')"
        )
        db.execute("""INSERT INTO scene_objects (
            id, name, project_id, primitive, sort_order, visible,
            position_x, position_y, position_z, quaternion_x, quaternion_y, quaternion_z,
            quaternion_w, scale_x, scale_y, scale_z
        ) VALUES ('target','Target','p','{"type":"cube"}',0,1,0,0,0,0,0,0,1,1,1,1)""")
    command.upgrade(config, REVISION)
    command.downgrade(config, PRIOR)  # No new history yet, so downgrade is safe.
    command.upgrade(config, REVISION)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        assert db.execute("SELECT id,incarnation FROM scene_objects").fetchall() == [
            ("target", "target")
        ]
        assert db.execute("SELECT pin_id,revision FROM comment_scene_diffs").fetchall() == [
            ("note", 1)
        ]
        db.execute(
            "INSERT INTO comment_messages(id,pin_id,text,author_kind) "
            "VALUES ('publication','note','Published proposal','local_agent')"
        )
        db.execute(
            "INSERT INTO comment_tool_activities VALUES "
            "('publication','note',1,'create_proposal','succeeded',123)"
        )
        db.execute(
            "INSERT INTO comment_proposal_versions VALUES "
            "('publication','note','note',1,4,'[]','[]','fixture','1 placement update')"
        )
        db.execute("INSERT INTO comment_proposal_applies VALUES ('publication',5)")
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
    with pytest.raises(
        RuntimeError, match="Refusing to discard saved comment tool and proposal history"
    ):
        command.downgrade(config, PRIOR)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (REVISION,)
        assert db.execute("SELECT version_id FROM comment_proposal_versions").fetchone() == (
            "publication",
        )
        db.execute("DELETE FROM comment_pins WHERE id='note'")
        for table in (
            "comment_tool_activities",
            "comment_proposal_versions",
            "comment_proposal_applies",
        ):
            assert db.execute(f"SELECT COUNT(*) FROM {table}").fetchone() == (0,)
        assert db.execute("SELECT id FROM scene_objects").fetchall() == [("target",)]
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
    command.downgrade(config, PRIOR)
