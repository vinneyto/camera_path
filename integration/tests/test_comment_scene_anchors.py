"""Anchor proposals through the real loopback API, agent CLI and migrated SQLite."""

import json
import os
import sqlite3
import subprocess
from contextlib import closing
from uuid import uuid4

import pytest
import test_approved_local_agent
from conftest import ROOT
from test_agent_cli import cli
from test_approved_local_agent import as_key
from test_comment_scene_diff import add_model, new_diff, replace
from test_comment_scene_groups import PUBLIC, SCENE, group
from test_comment_threads import CREATE, PINS, note, pin_thread

provision = test_approved_local_agent.provision
ANCHORS = "/anchors"
SAVED = {"label": "Saved reference", "surface_position": [-2.5, 0, 0.125]}
WEST = {
    "label": "West lookout",
    "surface_position": [-1.25, 0.125, -0.5],
    "surface_normal": [1, 2, 0],
    "lift": 0.5,
    "lift_axis": "surface_normal",
}
EAST = {
    "label": "East lookout",
    "surface_position": [1.5, -0.25, 0.75],
    "surface_normal": [0, 0, 1],
    "lift": 1.125,
    "lift_axis": "world_up",
}


def create_anchor(data):
    return {"op": "create_anchor", "data": data}


def assert_anchors(p, *expected):
    actual = p.get(ANCHORS).json()
    ids = {row["id"] for row in actual}
    assert len(ids) == len(actual) == len(expected)
    values = [{key: value for key, value in row.items() if key != "id"} for row in actual]
    assert sorted(values, key=lambda row: row["label"]) == sorted(
        [
            {"surface_normal": [0, 1, 0], "lift": 0, "lift_axis": "world_up", **data}
            for data in expected
        ],
        key=lambda row: row["label"],
    )
    return ids


def assert_unchanged(p, anchors, scene, proposal, diff):
    for path, before in [(ANCHORS, anchors), (SCENE, scene)]:
        after = p.get(path)
        assert (after.content, after.headers["etag"]) == (before.content, before.headers["etag"])
    assert p.get(diff).content == proposal.content


def test_agent_proposes_anchors_without_writing_until_editor_apply(editor, provision):
    p = editor.project()
    p.mutate("POST", ANCHORS, 201, json=SAVED)
    saved_ids = assert_anchors(p, SAVED)
    pin = p.mutate("POST", CREATE, 201, json=note("Review anchors", position=[0, 0, 0])).json()[
        "pin"
    ]["id"]
    diff = pin_thread(pin) + "/scene-diff"
    key = provision(approved=False)
    key_path = editor.directory / "anchor-proposal.key"
    with open(key_path, "x", opener=lambda p, flags: os.open(p, flags, 0o600)) as stream:
        stream.write(key["Authorization"].removeprefix("Bearer "))
    config = editor.directory / "anchor-proposal.toml"
    config.write_text(f'api_url = "{editor.url}"\nkey_file = "{key_path}"\n')
    result = cli(editor, config, "operations")
    assert result.returncode == 0
    operations = json.loads(result.stdout)
    assert "create_anchor" in operations["replaceCommentSceneDiff"]["summary"]
    assert "applyCommentSceneDiff" not in operations

    commands = [create_anchor(WEST), create_anchor(EAST)]
    body = editor.directory / "anchor-proposal.json"
    body.write_text(json.dumps({"revision": 0, "operations": commands}))
    args = ["--project-id", p.id, "--pin-id", pin]
    anchors, scene = p.get(ANCHORS), p.get(SCENE)
    tag = anchors.headers["etag"]
    assert tag == scene.headers["etag"]
    result = cli(editor, config, "replaceCommentSceneDiff", *args, "--json", str(body))
    assert result.returncode == 0, result.stderr
    draft = p.get(diff)
    proposal_id = draft.json()["proposal_id"]
    assert proposal_id and proposal_id != pin
    assert (
        draft.json()
        == json.loads(result.stdout)
        == {
            "state": "draft",
            "proposal_id": proposal_id,
            "revision": 1,
            "operations": commands,
            "receipt": None,
        }
    )
    result = cli(editor, config, "getCommentSceneDiff", *args)
    assert result.returncode == 0 and json.loads(result.stdout) == draft.json()
    public = editor.request("GET", p.path + PUBLIC, auth=False).json()
    assert public["proposals"] == [{"pin_id": pin, "pin_ids": [pin], **draft.json()}]
    assert public["preview_assets"] == []
    assert_unchanged(p, anchors, scene, draft, diff)

    apply = p.path + diff + "/apply"
    for credentials in ({}, key):
        as_key(editor, credentials, "POST", apply, 401, etag=tag, json={"revision": 1})
    as_key(editor, {}, "POST", p.path + ANCHORS, 401, etag=tag, json=WEST)
    as_key(editor, key, "PUT", p.path + diff, 409, json={"revision": 0, "operations": commands})
    editor.request("POST", apply, 409, headers={"If-Match": tag}, json={"revision": 2})
    assert_unchanged(p, anchors, scene, draft, diff)

    other_pin = p.mutate("POST", CREATE, 201, json=note("Independent", position=[1, 0, 0])).json()[
        "pin"
    ]["id"]
    current = p.get(ANCHORS)
    assert current.content == anchors.content and current.headers["etag"] != tag
    editor.request("POST", apply, 409, headers={"If-Match": tag}, json={"revision": 1})
    assert_unchanged(p, current, p.get(SCENE), draft, diff)
    scene_before_apply = p.get(SCENE).content
    tag = current.headers["etag"]
    receipt = editor.request("POST", apply, headers={"If-Match": tag}, json={"revision": 1})
    assert p.get(diff).json() == {
        "state": "applied",
        "proposal_id": proposal_id,
        "revision": 1,
        "operations": [],
        "receipt": receipt.json(),
    }
    assert p.get(ANCHORS).headers["etag"] == receipt.headers["etag"]
    assert p.get(SCENE).content == scene_before_apply
    assert {row["id"] for row in p.get(PINS).json()} == {other_pin}
    applied_ids = assert_anchors(p, SAVED, WEST, EAST)
    assert saved_ids < applied_ids
    editor.stop()
    editor.start()
    assert (
        editor.request("POST", apply, headers={"If-Match": tag}, json={"revision": 1}).content
        == receipt.content
    )
    assert assert_anchors(p, SAVED, WEST, EAST) == applied_ids


def test_ordinary_anchor_update_preserves_legacy_lift_on_readback(editor):
    p = editor.project()
    initial = p.mutate(
        "POST", ANCHORS, 201, json={"label": "Legacy anchor", "surface_position": [0, 1e308, 0]}
    ).json()
    path = f"{ANCHORS}/{initial['id']}"
    changed = p.mutate("PATCH", path, json={"lift": 1e308})
    assert changed.json() == {**initial, "lift": 1e308}

    saved = p.get(ANCHORS)
    assert saved.json() == [changed.json()]
    assert saved.headers["etag"] == changed.headers["etag"]

    renamed = p.mutate("PATCH", path, json={"label": "Renamed legacy anchor"})
    assert p.get(ANCHORS).json() == [{**changed.json(), "label": "Renamed legacy anchor"}]
    assert p.get(ANCHORS).headers["etag"] == renamed.headers["etag"]


def test_source_payload_uses_standalone_anchor_validation(editor):
    p = editor.project()
    p.mutate("POST", ANCHORS, 201, json=SAVED)
    diff = new_diff(p)
    draft = replace(editor, p, diff, create_anchor(WEST))
    anchors, scene = p.get(ANCHORS), p.get(SCENE)
    for invalid in [
        {"label": ""},
        {"label": "a" * 65},
        {"surface_position": [1, 2]},
        {"surface_position": [1, "Infinity", 3]},
        {"surface_normal": [0, 0, 0]},
        {"surface_normal": ["NaN", 1, 0]},
        {"lift": "Infinity"},
        {"surface_normal": [1e308, 0, 0], "lift": 2, "lift_axis": "surface_normal"},
        {"surface_position": [0, 1e308, 0], "lift": 1e308, "lift_axis": "world_up"},
        {"lift_axis": "sideways"},
        {"id": "not-an-authored-id"},
    ]:
        invalid_data = {**EAST, **invalid}
        p.mutate("POST", ANCHORS, 422, json=invalid_data)
        editor.request(
            "PUT",
            p.path + diff,
            422,
            json={"revision": 1, "operations": [create_anchor(WEST), create_anchor(invalid_data)]},
        )
        assert_unchanged(p, anchors, scene, draft, diff)
    editor.request(
        "PUT",
        p.path + diff,
        422,
        json={"revision": 1, "operations": [{**create_anchor(WEST), "object_id": str(uuid4())}]},
    )
    assert_unchanged(p, anchors, scene, draft, diff)


def test_late_mixed_failure_rolls_back_anchors_and_scene_objects(editor):
    p = editor.project()
    p.mutate("POST", ANCHORS, 201, json=SAVED)
    diff = new_diff(p)
    missing = {"op": "delete_model", "object_id": str(uuid4())}
    draft = replace(editor, p, diff, create_anchor(WEST), add_model(str(uuid4())), missing)
    anchors, scene = p.get(ANCHORS), p.get(SCENE)
    result = p.mutate("POST", diff + "/apply", 409, json={"revision": 1})
    assert "Operation 3" in result.json()["detail"]
    assert_unchanged(p, anchors, scene, draft, diff)


def test_structural_publication_never_inserts_anchors(editor):
    p = editor.project()
    p.mutate("POST", ANCHORS, 201, json=SAVED)
    diff = new_diff(p)
    anchors, scene = p.get(ANCHORS), p.get(SCENE)
    first, second, container = (str(uuid4()) for _ in range(3))
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db, db:
        db.execute("""CREATE TRIGGER reject_anchor_insert BEFORE INSERT ON anchors
            BEGIN SELECT RAISE(ABORT, 'unexpected anchor insert during publication'); END""")
    draft = replace(
        editor,
        p,
        diff,
        create_anchor(WEST),
        add_model(first),
        create_anchor(EAST),
        add_model(second),
        group(container, first, second),
    )
    assert {row["id"] for row in draft.json()["projection"]["upserts"]} == {
        first,
        second,
        container,
    }
    assert_unchanged(p, anchors, scene, draft, diff)
    # The same guard now forces a real SQLite failure during Apply. No partial
    # scene, marker, or ETag commits should escape the transaction.
    p.mutate("POST", diff + "/apply", 500, json={"revision": 1})
    assert_unchanged(p, anchors, scene, draft, diff)
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db, db:
        db.execute("DROP TRIGGER reject_anchor_insert")
    p.mutate("POST", diff + "/apply", json={"revision": 1})
    assert_anchors(p, SAVED, WEST, EAST)
    assert {row["id"] for row in p.get(SCENE).json()} == {first, second, container}


@pytest.mark.skipif(os.environ.get("CP_TEST_ANCHOR_PREVIEW") != "1", reason="requires Chromium")
@pytest.mark.parametrize("case", ["guest", "before", "after", "only-before"])
def test_anchor_proposal_browser(editor, case):
    p = editor.project(f"Anchor proposal comparison: {case}")
    saved = [
        {"label": "Saved reference", "surface_position": [-1.4, 0, 1.5], "lift": 0.6},
        {"label": "Saved path endpoint", "surface_position": [-3.6, 0, -0.75], "lift": 0.6},
    ]
    west = {**WEST, "surface_position": [0.1, 0.125, -0.5]}
    east = {**EAST, "surface_position": [2.4, 0, 0.75]}
    independent = {"label": "Independent preview", "surface_position": [4.1, 0, 0.25]}
    ids = [p.mutate("POST", ANCHORS, 201, json=data).json()["id"] for data in saved]
    p.mutate("POST", "/segments/spline", 201, json={"anchor_ids": ids, "tension": 0})
    trajectory = p.get("/trajectory").content
    model = p.mutate(
        "POST",
        SCENE,
        201,
        json={
            "primitive": '{"type":"cube","color":"#405873"}',
            "position": [0, -0.27, 0],
            "scale": [10, 0.5, 5],
        },
    ).json()["id"]
    title = "Review two lookout anchors"
    pin = p.mutate("POST", CREATE, 201, json=note(title, position=[0, 0, 1.9])).json()["pin"]["id"]
    diff = pin_thread(pin) + "/scene-diff"
    other = new_diff(p) if case != "only-before" else None
    anchors, scene, pins = p.get(ANCHORS), p.get(SCENE), p.get(PINS)
    draft = replace(editor, p, diff, create_anchor(west), create_anchor(east))
    other_draft = replace(editor, p, other, create_anchor(independent)) if other else None
    assert_unchanged(p, anchors, scene, draft, diff)

    capture = os.environ.get("CP_ANCHOR_CAPTURE_DIR")
    config = {
        "project": p.id,
        "backend": editor.url,
        "anchorCase": case,
        "capture": capture,
        "title": title,
        "model": model,
        "saved": [
            {"label": saved[0]["label"], "world": [-1.4, 0.6, 1.5]},
            {"label": saved[1]["label"], "world": [-3.6, 0.6, -0.75]},
        ],
        "selected": [
            {"label": west["label"], "world": [0.6, 1.125, -0.5]},
            {"label": east["label"], "world": [2.4, 1.125, 0.75]},
        ],
        "independent": {"label": independent["label"], "world": [4.1, 0, 0.25]} if other else None,
        "applyPath": p.path + diff + "/apply",
        "etag": anchors.headers["etag"],
        "revision": draft.json()["revision"],
        "proposalId": draft.json()["proposal_id"],
        "anchorBody": anchors.text,
    }
    subprocess.run(
        ["node", "scripts/scene-review-http-browser.mjs"],
        cwd=ROOT / "frontend",
        check=True,
        timeout=120,
        env={
            **os.environ,
            "CP_REVIEW_HTTP_TOKEN": editor.token,
            "CP_REVIEW_HTTP_CONFIG": json.dumps(config),
        },
    )
    if other:
        assert p.get(other).content == other_draft.content
    assert p.get("/trajectory").content == trajectory
    if capture or case == "guest":
        assert_unchanged(p, anchors, scene, draft, diff)
        assert p.get(PINS).content == pins.content
    else:
        applied = p.get(diff).json()
        next_revision = int(anchors.headers["etag"].strip('"')) + 1
        assert applied["state"] == "applied"
        assert applied["receipt"]["applied_scene_revision"] == next_revision
        assert p.get(ANCHORS).headers["etag"] == f'"{next_revision}"'
        assert set(ids) < assert_anchors(p, *saved, west, east)
        assert p.get(SCENE).content == scene.content
        assert p.get(PINS).json() == [row for row in pins.json() if row["id"] != pin]
