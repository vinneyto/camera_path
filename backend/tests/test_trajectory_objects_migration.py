import json
import sqlite3
from contextlib import closing

import pytest
from alembic.config import Config

from alembic import command
from camera_path.config import settings

PREDECESSOR = "20261230_0089_merge_touch_history"
NATIVE = "20261231_0090_trajectory_objects"

TRACKS = {
    "camera_position": {
        "kind": "camera_position",
        "keys": [{"id": "p", "time_seconds": 0, "value": {"kind": "world", "position": [1, 2, 3]}}],
    },
    "camera_orientation": {
        "kind": "camera_orientation",
        "keys": [
            {
                "id": "o",
                "time_seconds": 0,
                "value": {"kind": "quaternion", "quaternion": [0, 0, 0, 1]},
            }
        ],
    },
    "camera_fov": {
        "kind": "camera_fov",
        "keys": [{"id": "f", "time_seconds": 0, "fov_degrees": 45}],
    },
}


def test_native_camera_downgrade_preserves_route_free_timelines_and_history(tmp_path, monkeypatch):
    path = tmp_path / "native.sqlite"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{path}")
    config = Config("alembic.ini")
    command.upgrade(config, PREDECESSOR)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("INSERT INTO projects (id,name,revision) VALUES ('p','No route',2)")
        db.execute(
            "INSERT INTO project_timelines VALUES ('p', ?)",
            (json.dumps({"duration_seconds": 5}),),
        )
    command.upgrade(config, NATIVE)

    for field, value in TRACKS.items():
        data = json.dumps({"duration_seconds": 5, field: value})
        with closing(sqlite3.connect(path)) as db, db:
            db.execute("UPDATE project_timelines SET data = ?", (data,))
            assert db.execute("SELECT trajectory_objects FROM projects").fetchone() == (None,)
        with pytest.raises(RuntimeError, match="saved native camera tracks"):
            command.downgrade(config, PREDECESSOR)
        with closing(sqlite3.connect(path)) as db:
            assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (NATIVE,)
            assert db.execute("SELECT data FROM project_timelines").fetchone() == (data,)
            assert db.execute("SELECT trajectory_objects FROM projects").fetchone() == (None,)
            assert db.execute("SELECT revision FROM projects").fetchone() == (2,)

    # Even if native state was undone, the old executable cannot redo it.
    history = json.dumps(
        [
            {
                "table": "project_timelines",
                "key": ["p"],
                "before": {"data": {"duration_seconds": 5}},
                "after": {"data": {"duration_seconds": 5, **TRACKS}},
            },
        ]
    )
    with closing(sqlite3.connect(path)) as db, db:
        db.execute(
            "UPDATE project_timelines SET data = ?",
            (json.dumps({"duration_seconds": 5, "camera_fov": None}),),
        )
        db.execute(
            "INSERT INTO scene_edit_history VALUES ('p','editor',2,'Native motion',1,?)",
            (history,),
        )
    with pytest.raises(RuntimeError, match="native trajectory or camera scene history"):
        command.downgrade(config, PREDECESSOR)
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute("SELECT operations FROM scene_edit_history").fetchone() == (history,)
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (NATIVE,)
        db.execute("DELETE FROM scene_edit_history")

    command.downgrade(config, PREDECESSOR)
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (PREDECESSOR,)
        assert "trajectory_objects" not in {
            row[1] for row in db.execute("PRAGMA table_info(projects)")
        }
        assert json.loads(db.execute("SELECT data FROM project_timelines").fetchone()[0]) == {
            "duration_seconds": 5
        }
        assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
