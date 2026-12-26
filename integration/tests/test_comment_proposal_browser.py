"""Mounted comment conversation and immutable versions over disposable HTTP/SQLite."""

import json
import os
import secrets
import sqlite3
import subprocess
from contextlib import closing

import pytest
from conftest import ROOT
from test_comment_threads import CREATE, note, pin_thread


@pytest.mark.skipif(os.environ.get("CP_TEST_PROPOSAL_BROWSER") != "1", reason="requires Chromium")
@pytest.mark.parametrize(
    ("layout", "scenario"),
    [
        ("desktop", "standard"),
        ("mobile", "standard"),
        ("desktop", "acknowledged"),
        ("desktop", "lost"),
    ],
)
def test_conversation_proposal_browser(editor, layout, scenario):
    preview_only = os.environ.get("CP_TEST_PROPOSAL_PREVIEW_ONLY") == "1"
    if preview_only and scenario == "lost":
        pytest.skip("lost acknowledgement requires a browser Apply")
    driver = secrets.token_urlsafe(24)
    editor.stop()
    editor.env.update(
        CAMERA_PATH_COMMENT_EVENT_BROWSER_ORIGINS=editor.url,
        CP_TEST_COMMENT_PROPOSAL_DRIVER=driver,
    )
    editor.command = [
        str(ROOT / "backend/.venv/bin/python"),
        "-m",
        "uvicorn",
        "comment_proposal_browser_app:app",
        "--app-dir",
        str(ROOT / "integration/tests/fixtures"),
        "--host",
        "127.0.0.1",
        "--port",
        str(editor.port),
    ]
    editor.start()
    project = editor.project("Immersive scene review")
    anchors = [project.anchor(f"View {i}", position=[i * 2, 0, 0])["id"] for i in range(3)]
    project.mutate("POST", "/segments/spline", 201, json={"anchor_ids": anchors, "tension": 0})
    model = project.mutate(
        "POST",
        "/scene-objects",
        201,
        json={"primitive": '{"type":"cube","color":"#ce4841"}'},
    ).json()
    other = project.mutate(
        "POST",
        "/scene-objects",
        201,
        json={
            "primitive": '{"type":"cube","color":"#598cf0"}',
            "position": [2, 0, 0],
        },
    ).json()
    first = project.mutate(
        "POST", CREATE, 201, json=note("Could we move the coral cube?", position=[0, 0.6, 0])
    ).json()
    plain = project.mutate(
        "POST", CREATE, 201, json=note("Ordinary note", position=[-1.6, 0, 0])
    ).json()
    path = pin_thread(first["pin"]["id"])
    version_path = path + "/scene-proposals"
    recovery = {}
    if scenario != "standard":
        neighbor = project.mutate(
            "POST", CREATE, 201, json=note("Move the blue cube", position=[2, 0.6, 0])
        ).json()
        conflict = project.mutate(
            "POST", CREATE, 201, json=note("Hide the coral cube", position=[-2.7, 0.6, 0])
        ).json()
        detach = project.mutate(
            "POST", CREATE, 201, json=note("Detach the coral cube's child", position=[1, 1.6, 0])
        ).json()
        child = project.mutate(
            "POST",
            "/scene-objects",
            201,
            json={
                "primitive": '{"type":"cube","color":"#e9b847"}',
                "parent_id": model["id"],
                "position": [1, 1, 0],
            },
        ).json()
        third = project.mutate(
            "POST",
            "/scene-objects",
            201,
            json={
                "primitive": '{"type":"cube","color":"#55aa66"}',
                "position": [-2, 0, 0],
            },
        ).json()
        neighbor_id, conflict_id = neighbor["pin"]["id"], conflict["pin"]["id"]
        for draft_path, target, changes in [
            (path, model, {"position": [8, 0, 0]}),
            (pin_thread(neighbor_id), other, {"position": [5, 0, 0]}),
            (pin_thread(conflict_id), model, {"visible": False}),
            (pin_thread(detach["pin"]["id"]), child, {"parent_id": None}),
        ]:
            assert (
                project.mutate(
                    "PUT",
                    draft_path + "/scene-diff",
                    json={
                        "revision": 0,
                        "operations": [
                            {"op": "update_model", "object_id": target["id"], "changes": changes}
                        ],
                    },
                ).json()["state"]
                == "draft"
            )
        recovery = {
            "neighbor": neighbor_id,
            "conflict": conflict_id,
            "child": child["id"],
            "plain": plain["pin"]["id"],
            "plainOwner": plain["message"]["id"],
            "third": third["id"],
        }
    token = editor.token
    restored = editor.login()
    assert token != restored
    subprocess.run(
        ["node", "scripts/comment-proposal-browser.mjs"],
        cwd=ROOT / "frontend",
        check=True,
        timeout=160,
        env={
            **os.environ,
            "CP_TEST_PROPOSAL_DRIVER": driver,
            "CP_TEST_PROPOSAL_TOKEN": token,
            "CP_TEST_PROPOSAL_RESTORED_TOKEN": restored,
            "CP_TEST_PROPOSAL_CONFIG": json.dumps(
                {
                    "backend": editor.url,
                    "project": project.id,
                    "model": model["id"],
                    "other": other["id"],
                    "pin": first["pin"]["id"],
                    "owner": first["message"]["id"],
                    "layout": layout,
                    "scenario": scenario,
                    **recovery,
                }
            ),
        },
    )
    if scenario != "standard":
        saved = {obj["id"]: obj for obj in project.get("/scene-objects").json()}
        assert saved[model["id"]]["position"] == ([0, 0, 0] if preview_only else [7, 0, 0])
        assert saved[model["id"]]["visible"]
        assert saved[child["id"]] == child
        assert (
            project.get(pin_thread(detach["pin"]["id"]) + "/scene-diff").json()["state"] == "draft"
        )
        assert saved[other["id"]]["position"] == ([5, 0, 0] if scenario == "lost" else [2, 0, 0])
        assert saved[third["id"]]["position"] == ([-3, 0, 0] if scenario == "lost" else [-2, 0, 0])
        assert project.get(pin_thread(conflict_id) + "/scene-diff").json()["state"] == "draft"
        assert project.get(pin_thread(neighbor_id) + "/scene-diff").json()["state"] == (
            "applied" if scenario == "lost" else "draft"
        )
        if preview_only:
            assert project.get(path + "/scene-diff").json()["state"] == "draft"
            assert len(project.get(version_path).json()["versions"]) == 2
        else:
            editor.request("GET", project.path + version_path, 404)
            versions = project.get(pin_thread(recovery["plain"]) + "/scene-proposals").json()[
                "versions"
            ]
            assert [v["state"] for v in versions] == (
                ["applied", "conflict"] if scenario == "lost" else []
            )
            with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db:
                assert db.execute("SELECT version_id FROM comment_proposal_applies").fetchall() == [
                    (v["version_id"],) for v in versions if v["receipt"]
                ]
        return
    versions = project.get(version_path).json()["versions"]
    if preview_only:
        assert [v["state"] for v in versions] == ["pending"] * 3
        assert project.get("/scene-objects").json() == [model, other]
        return
    assert [v["state"] for v in versions] == ["applied", "conflict", "conflict"]
    assert versions[0]["operations"][0]["changes"]["position"] == [-1, 0, 0]
    assert versions[0]["receipt"]["version_id"] == versions[0]["version_id"]
    assert (
        project.get(version_path + "/" + versions[0]["version_id"]).json()["version"] == versions[0]
    )
    saved = {
        scene_object["id"]: scene_object for scene_object in project.get("/scene-objects").json()
    }
    assert saved[model["id"]]["position"] == [-1, 0, 0]
    assert saved[other["id"]]["position"] == [3, 0, 0]  # The independent drift, not v2's change.
    assert editor.request("GET", "/api/v1/library").json() == []
    assert project.get(path + "/scene-diff").json()["state"] == "none"
    assert len(project.get(pin_thread(plain["pin"]["id"])).json()["messages"]) == 1
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db:
        assert db.execute("SELECT version_id FROM comment_proposal_applies").fetchall() == [
            (versions[0]["version_id"],)
        ]
