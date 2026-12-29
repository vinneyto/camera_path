"""Opt-in exact-source API/frontend version matrix against one disposable SQLite DB."""

import json
import os
import sqlite3
import subprocess
from contextlib import closing
from pathlib import Path

import pytest
from conftest import ROOT, Backend, Project

PREDECESSOR = os.environ.get("CP_TIMELINE_PREDECESSOR")
OLD_MIGRATION = "20261228_0074"
NEW_MIGRATION = "20261228_0084_project_timeline"
CAPABILITY = "/api/v1/capabilities/project-timeline"
NORMALIZED = [0.13, 0.37, 0.77]


def boot_source(backend, source):
    backend.stop()
    runtime_path = source / "backend/src"
    backend.env["PYTHONPATH"] = str(runtime_path)
    observed = subprocess.check_output(
        [backend.command[0], "-c", "import camera_path.api; print(camera_path.api.__file__)"],
        cwd=backend.directory,
        env=backend.env,
        stderr=backend.log,
        timeout=30,
        text=True,
    )
    assert Path(observed.strip()).resolve() == runtime_path / "camera_path/api.py"
    backend.start()


def migration_config(backend, source):
    path = backend.directory / "timeline-alembic.ini"
    path.write_text(
        (source / "backend/alembic.ini")
        .read_text()
        .replace("script_location = alembic", f"script_location = {source / 'backend/alembic'}")
    )
    return path


def seed_varying_route(backend, name):
    project = backend.project(name)
    anchors = [project.anchor(str(z), (0, 0, z))["id"] for z in (5, -3)]
    project.mutate("POST", "/segments/spline", 201, json={"anchor_ids": anchors})
    keys = [
        project.mutate(
            "POST", "/motion/keyframes", 201, json={"path_position": u, "speed": speed}
        ).json()["id"]
        for u, speed in [(0.1, 0.5), (0.5, 2.0), (0.9, 0.75)]
    ]
    return project, keys


def read_legacy_rows(backend, project):
    with closing(sqlite3.connect(backend.directory / "db.sqlite3")) as db:
        return {
            table: db.execute(
                f"SELECT * FROM {table} WHERE project_id=? ORDER BY rowid", (project.id,)
            ).fetchall()
            for table in (
                "anchors",
                "trajectory_segments",
                "motion_profiles",
                "speed_keyframes",
                "camera_tracks",
                "scene_points",
                "aim_keyframes",
                "orientation_keyframes",
                "depth_of_field_keyframes",
            )
        }


def read_timeline_row(backend, project):
    with closing(sqlite3.connect(backend.directory / "db.sqlite3")) as db:
        return db.execute(
            "SELECT data FROM project_timelines WHERE project_id=?", (project.id,)
        ).fetchone()


def read_migration(backend):
    with closing(sqlite3.connect(backend.directory / "db.sqlite3")) as db:
        return db.execute("SELECT version_num FROM alembic_version").fetchall()


def mounted(
    backend, project, label, values, *, old_ui=None, support=False, stationary=False, create=False
):
    config = {
        "project": project.id,
        "backend": backend.url,
        "layout": "desktop",
        "trajectoryCase": "timeline-rollout",
        "frontendRoot": str(old_ui / "frontend") if old_ui else None,
        "supportsAuthoring": support,
        "stationary": stationary,
        "values": values,
        "create": create,
    }
    result = subprocess.run(
        ["node", "scripts/scene-review-http-browser.mjs"],
        cwd=ROOT / "frontend",
        timeout=70,
        env={
            **os.environ,
            "CP_TEST_TRAJECTORY_PREVIEW": "1",
            "CP_REVIEW_HTTP_TOKEN": backend.token,
            "CP_REVIEW_HTTP_CONFIG": json.dumps(config),
        },
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode != 0:
        pytest.fail(f"{label}\n{result.stdout}\n{result.stderr}", pytrace=False)
    body = json.loads(
        next(
            line.removeprefix("CP484_ROLLOUT=")
            for line in result.stdout.splitlines()
            if line.startswith("CP484_ROLLOUT=")
        )
    )
    if create:
        created = Project(backend, body["created"]).get("/trajectory/compiled").json()
        if support:
            assert created["timeline"]["camera_progress"] is None
            assert created["timeline"]["duration_seconds"] == 10
        else:
            assert "timeline" not in created
    print(f"{label}: {json.dumps(body, sort_keys=True)}")
    return body


def compare_samples(observed, expected):
    for actual, old in zip(observed["samples"], expected["samples"], strict=True):
        assert actual["seconds"] == pytest.approx(old["seconds"], abs=1e-8)
        assert actual["pose"] == pytest.approx(old["pose"], abs=1e-8)


@pytest.mark.skipif(not PREDECESSOR, reason="requires exact predecessor source and Chromium")
def test_exact_timeline_frontend_api_matrix_and_code_only_reset(tmp_path):
    predecessor = Path(PREDECESSOR).resolve()
    current = ROOT.resolve()
    assert predecessor != current
    backend = Backend(tmp_path)
    prefix = backend.bootstrap[:3]
    try:
        backend.env["PYTHONPATH"] = str(predecessor / "backend/src")
        backend.bootstrap = [
            *prefix,
            "-c",
            str(migration_config(backend, predecessor)),
            "upgrade",
            "head",
        ]
        backend.setup()
        backend.login()
        assert read_migration(backend) == [(OLD_MIGRATION,)]
        project, keys = seed_varying_route(backend, "Pre-migration varying route")
        reset, _ = seed_varying_route(backend, "Rollback reset witness")
        compiled = project.get("/trajectory/compiled")
        legacy_rows = read_legacy_rows(backend, project)
        backend.request("GET", CAPABILITY, 404, auth=False)
        baseline = mounted(
            backend,
            project,
            "old frontend / old API, before migration",
            NORMALIZED,
            old_ui=predecessor,
        )
        times = [sample["seconds"] for sample in baseline["samples"]]
        # Equal progress increments do not take equal seconds on this persisted curve.
        assert (times[1] - times[0]) / (NORMALIZED[1] - NORMALIZED[0]) != pytest.approx(
            (times[2] - times[1]) / (NORMALIZED[2] - NORMALIZED[1])
        )
        new_ui_old_api = mounted(
            backend, project, "new frontend / old API, authoring gated", times, create=True
        )
        compare_samples(new_ui_old_api, baseline)
        assert project.get("/trajectory/compiled").content == compiled.content

        backend.stop()
        backend.env["PYTHONPATH"] = str(current / "backend/src")
        subprocess.run(
            [*prefix, "-c", str(migration_config(backend, current)), "upgrade", "head"],
            cwd=backend.directory,
            env=backend.env,
            stdout=backend.log,
            stderr=backend.log,
            timeout=30,
            check=True,
        )
        boot_source(backend, current)
        assert read_migration(backend) == [(NEW_MIGRATION,)]
        capability = backend.request("GET", CAPABILITY, auth=False)
        assert capability.json()["version"] == 1
        assert capability.json()["visibility_tracks"] is True
        assert capability.headers["cache-control"] == "no-store"
        assert project.get("/trajectory/compiled").content == compiled.content
        assert read_legacy_rows(backend, project) == legacy_rows
        assert read_timeline_row(backend, project) is None
        old_ui_new_api = mounted(
            backend, project, "old frontend / new API, pre-overlay", NORMALIZED, old_ui=predecessor
        )
        compare_samples(old_ui_new_api, baseline)
        new_both = mounted(
            backend,
            project,
            "new frontend / new API, pre-overlay",
            times,
            support=True,
            create=True,
        )
        compare_samples(new_both, baseline)
        assert project.get("/trajectory/compiled").content == compiled.content

        authored_duration = compiled.json()["duration_seconds"] + 2
        # A retained but empty seconds orientation track exposes the clock without
        # moving the camera. Route geometry alone no longer exposes the panel.
        payload = {
            "camera_progress": None,
            "duration_seconds": authored_duration,
            "orientation": {"kind": "camera_orientation", "keys": []},
        }
        written = project.mutate("PATCH", "/timeline", json=payload)
        reset_overlay = reset.mutate(
            "PATCH", "/timeline", json={"duration_seconds": 9, "camera_progress": None}
        ).json()["timeline"]
        overlay = written.json()["timeline"]
        assert overlay["duration_seconds"] == authored_duration
        assert overlay["camera_progress"] is None
        assert {k: v for k, v in written.json().items() if k not in {"timeline", "revision"}} == {
            k: v for k, v in compiled.json().items() if k != "revision"
        }
        assert read_legacy_rows(backend, project) == legacy_rows
        row = read_timeline_row(backend, project)
        reset_row = read_timeline_row(backend, reset)
        assert json.loads(row[0]) == overlay
        assert json.loads(reset_row[0]) == reset_overlay
        boot_source(backend, current)
        assert project.get("/trajectory/compiled").content == written.content
        assert project.get("/trajectory/compiled").headers["etag"] == written.headers["etag"]
        assert read_timeline_row(backend, project) == row
        assert read_legacy_rows(backend, project) == legacy_rows
        compare_samples(
            mounted(
                backend,
                project,
                "old frontend / new API, after overlay and restart",
                NORMALIZED,
                old_ui=predecessor,
            ),
            baseline,
        )
        new_stationary = mounted(
            backend,
            project,
            "new frontend / new API, after overlay and restart",
            times,
            stationary=True,
            support=True,
        )
        assert new_stationary["max"] == authored_duration

        boot_source(backend, predecessor)  # code only, deliberately no Alembic downgrade
        assert read_migration(backend) == [(NEW_MIGRATION,)]
        backend.request("GET", CAPABILITY, 404, auth=False)
        assert "timeline" not in project.get("/trajectory/compiled").json()
        assert read_timeline_row(backend, project) == row
        assert read_legacy_rows(backend, project) == legacy_rows
        project.mutate("PATCH", f"/motion/keyframes/{keys[1]}", json={"speed": 3.25})
        changed = project.get("/trajectory/compiled").json()
        assert changed["duration_seconds"] != compiled.json()["duration_seconds"]
        old_reset = reset.mutate("POST", "/reset")
        assert old_reset.json()["segment_count"] == 0
        assert "timeline" not in reset.get("/trajectory/compiled").json()
        assert read_timeline_row(backend, reset) == reset_row
        print(
            "predecessor code-only reset: HTTP 200, zero segments, "
            "overlay row still present (rollback fence)"
        )

        boot_source(backend, current)
        assert project.get("/trajectory/compiled").json() == {**changed, "timeline": overlay}
        assert project.get("/motion").json()["keyframes"][keys[1]]["speed"] == 3.25
        assert read_timeline_row(backend, project) == row
        reset_after = reset.get("/trajectory/compiled").json()
        assert reset_after["position_segments"] == []
        assert reset_after["timeline"] == reset_overlay
        reset.mutate("POST", "/reset")
        assert "timeline" not in reset.get("/trajectory/compiled").json()
        assert read_timeline_row(backend, reset) is None
        print(
            "roll-forward: retained primary overlay + old speed edit; "
            "compatible reset clears residual overlay"
        )
    finally:
        backend.close()
