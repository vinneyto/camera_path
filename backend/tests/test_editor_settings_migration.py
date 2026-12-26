import sqlite3
from contextlib import closing

import pytest
from alembic.script import ScriptDirectory
from test_comment_scene_diff_migration import migration_config

from alembic import command

BASE = "20261222_0068"
PERSONAL_SETTINGS = "20261226_0069"


def test_personal_settings_upgrade_preserves_shared_profile_and_does_not_copy_it(
    tmp_path, monkeypatch
):
    path = tmp_path / "editor-settings.sqlite3"
    config = migration_config(monkeypatch, path)
    script = ScriptDirectory.from_config(config)
    (head,) = script.get_heads()
    assert PERSONAL_SETTINGS in {
        revision.revision for revision in script.iterate_revisions(head, "base")
    }
    assert script.get_revision(PERSONAL_SETTINGS).down_revision == BASE
    command.upgrade(config, BASE)

    with closing(sqlite3.connect(path)) as db, db:
        db.execute(
            "INSERT INTO user_settings(user_id,webgpu_tile_renderer,show_grid,gaussian_dpr) "
            "VALUES ('legacy-viewer',1,0,'system')"
        )
        legacy = db.execute("SELECT * FROM user_settings").fetchall()
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (BASE,)

    command.upgrade(config, PERSONAL_SETTINGS)
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute("SELECT * FROM user_settings").fetchall() == legacy
        assert db.execute("SELECT * FROM editor_settings").fetchall() == []
        db.execute(
            "INSERT INTO editor_settings(user_id,accent_color) VALUES ('editor-a','#10243a')"
        )
        assert db.execute("SELECT * FROM editor_settings").fetchall() == [
            ("editor-a", None, None, None, "#10243a")
        ]
    with pytest.raises(RuntimeError, match="Remove saved editor preferences"):
        command.downgrade(config, BASE)
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (
            PERSONAL_SETTINGS,
        )
        assert db.execute("SELECT accent_color FROM editor_settings").fetchone() == ("#10243a",)
        db.execute("DELETE FROM editor_settings")
    command.downgrade(config, BASE)
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT * FROM user_settings").fetchall() == legacy
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (BASE,)
