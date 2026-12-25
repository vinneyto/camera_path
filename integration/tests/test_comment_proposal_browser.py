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
@pytest.mark.parametrize("layout", ["desktop", "mobile"])
def test_conversation_proposal_browser(editor, layout):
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
                }
            ),
        },
    )
    versions = project.get(version_path).json()["versions"]
    if os.environ.get("CP_TEST_PROPOSAL_PREVIEW_ONLY") == "1":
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
