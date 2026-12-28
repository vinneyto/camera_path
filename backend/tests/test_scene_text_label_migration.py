import sqlite3
from contextlib import closing
from pathlib import Path

import pytest
from alembic.config import Config
from alembic.script import ScriptDirectory

from alembic import command
from camera_path.config import settings

PRIOR = "20261226_0071"
LABELS = "20261228_0072"


def test_scene_text_label_migration_preserves_existing_project_and_requires_empty_downgrade(
    tmp_path, monkeypatch
):
    path = tmp_path / "labels.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{path}")
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).resolve().parents[1] / "alembic"))
    command.upgrade(config, PRIOR)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("INSERT INTO projects (id, name, revision) VALUES ('p', 'Existing', 7)")
    command.upgrade(config, LABELS)
    scripts = ScriptDirectory.from_config(config)
    assert len(scripts.get_heads()) == 1 and scripts.get_revision(LABELS).down_revision == PRIOR
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        assert db.execute("SELECT id, revision FROM projects").fetchall() == [("p", 7)]
        db.execute("""
            INSERT INTO scene_text_labels (id, project_id, position, text, line_mode, format)
            VALUES ('label', 'p', '[1.5,2,3]', 'hello', 'single-line', 'plain')
        """)
    with pytest.raises(RuntimeError, match="Remove scene text labels"):
        command.downgrade(config, PRIOR)
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (LABELS,)
        assert db.execute("SELECT text FROM scene_text_labels").fetchone() == ("hello",)
        db.execute("DELETE FROM scene_text_labels")
    command.downgrade(config, PRIOR)
    command.upgrade(config, LABELS)
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT id, revision FROM projects").fetchall() == [("p", 7)]
        assert db.execute("SELECT id FROM scene_text_labels").fetchall() == []
