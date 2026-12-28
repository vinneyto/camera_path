"""Mounted visibility form -> generated client -> Next proxy -> loopback API."""

import json
import os
import subprocess

import pytest
from conftest import ROOT
from test_scene_groups import BOX, OBJECTS
from test_timeline_rollout import read_timeline_row
from test_timeline_visibility import COMPILED, key, saved_rows, track


@pytest.mark.skipif(
    os.environ.get("CP_TEST_VISIBILITY_AUTHORING_UI") != "1",
    reason="requires frontend Vitest dependencies",
)
def test_mounted_visibility_save(editor):
    project = editor.project("Visibility editor mount")

    def cube(x, color):
        return project.mutate(
            "POST",
            OBJECTS,
            201,
            json={
                "primitive": json.dumps({"type": "cube", "color": color}),
                "position": [x, 0, 0],
            },
        ).json()["id"]

    first = cube(-2, "#ff3030")
    second = cube(2, "#3030ff")
    hidden = cube(0, "#30ff30")
    removed = project.mutate("POST", OBJECTS, 201, json={**BOX, "position": [4, 0, 0]}).json()["id"]
    group = project.mutate(
        "POST", f"{OBJECTS}/group", 201, json={"name": "Assembly", "object_ids": [first, hidden]}
    ).json()["id"]
    project.mutate("PATCH", f"{OBJECTS}/{hidden}", json={"visible": False})
    kept = track(second, key("kept", 1, True), enabled=False)
    retired = track(removed, key("retired", 4, False))
    project.mutate(
        "PATCH",
        "/timeline",
        json={
            "duration_seconds": 10,
            "camera_progress": None,
            "visibility_tracks": [kept, retired],
        },
    )
    project.mutate("DELETE", f"{OBJECTS}/{removed}", 204)
    before = project.get(COMPILED)
    before_scene = project.get(OBJECTS)
    assert before_scene.headers["etag"] == before.headers["etag"]
    before_rows = saved_rows(editor, project)
    assert before.json()["timeline"]["stale_visibility_tracks"] == [retired]
    assert editor.token
    subprocess.run(
        [
            "node",
            "node_modules/vitest/vitest.mjs",
            "run",
            "--maxWorkers=1",
            "apps/host/src/server/visibility-track-save.integration.test.tsx",
            "-t",
            "through Next and real HTTP",
        ],
        cwd=ROOT / "frontend",
        env={
            **os.environ,
            "CP_VISIBILITY_UI_BACKEND": editor.url,
            "CP_VISIBILITY_UI_PROJECT": project.id,
            "CP_VISIBILITY_UI_TOKEN": editor.token,
            "CP_VISIBILITY_UI_GROUP": group,
            "CP_VISIBILITY_UI_ETAG": before.headers["etag"],
        },
        check=True,
        timeout=45,
    )
    result = project.get(COMPILED)
    saved = result.json()
    assert saved["revision"] == before.json()["revision"] + 1
    assert result.headers["etag"] == f'"{saved["revision"]}"'
    current = saved["timeline"]
    assert current["duration_seconds"] == 10 and current["camera_progress"] is None
    assert current["stale_visibility_tracks"] == [retired]
    retained, authored = current["visibility_tracks"]
    assert retained == kept
    assert authored == track(group, key(authored["keys"][0]["id"], 2.5, False), kind="group")
    after_scene = project.get(OBJECTS)
    assert after_scene.headers["etag"] == result.headers["etag"]
    assert after_scene.json() == before_scene.json()
    assert saved_rows(editor, project) == before_rows
    stored = json.loads(read_timeline_row(editor, project)[0])
    assert stored["visibility_tracks"] == [kept, retired, authored]
    assert stored["retired_visibility_target_ids"] == [removed]
    if os.environ.get("CP_TEST_VISIBILITY_BROWSER") == "1":
        subprocess.run(
            ["node", "scripts/timeline-visibility-spark-witness.mjs"],
            cwd=ROOT / "frontend",
            env={
                **os.environ,
                "CP_VISIBILITY_BROWSER_TOKEN": editor.token,
                "CP_VISIBILITY_BROWSER_CONFIG": json.dumps(
                    {
                        "backend": editor.url,
                        "project": project.id,
                        "group": group,
                        "target": first,
                        "control": second,
                        "etag": result.headers["etag"],
                        "authoredTime": 2.5,
                    }
                ),
            },
            check=True,
            timeout=120,
        )
        assert project.get(COMPILED).json() == saved
        assert project.get(OBJECTS).json() == before_scene.json()
        assert saved_rows(editor, project) == before_rows
    print(
        json.dumps(
            {
                "initial_etag": before.headers["etag"],
                "saved_etag": result.headers["etag"],
                "sqlite_seconds": stored["visibility_tracks"][-1]["keys"][0]["time_seconds"],
                "sqlite_value": stored["visibility_tracks"][-1]["keys"][0]["value"],
                "untouched_scene": True,
                "retained_disabled_and_stale_tracks": True,
            }
        )
    )
