"""Visibility authoring over the real revisioned API and disposable SQLite."""

import json
import os
import sqlite3
from contextlib import closing
from pathlib import Path

import pytest
from conftest import ROOT
from test_api_keys import issue
from test_comment_scene_diff import add_model, new_diff, replace
from test_library import upload
from test_scene_groups import BOX, OBJECTS
from test_scene_skybox import _png
from test_timeline_rollout import boot_source, read_timeline_row

CAPABILITY = "/api/v1/capabilities/project-timeline"
COMPILED = "/trajectory/compiled"
PREDECESSOR = os.environ.get("CP_VISIBILITY_PREDECESSOR")


def key(id_, seconds, value):
    return {"id": id_, "time_seconds": seconds, "value": value}


def track(id_, *keys, kind="placement", enabled=True):
    return {
        "property": "visible",
        "target": {"kind": kind, "id": id_},
        "enabled": enabled,
        "keys": list(keys),
    }


def saved_rows(editor, project):
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db:
        return db.execute(
            "SELECT * FROM scene_objects WHERE project_id=? ORDER BY sort_order", (project.id,)
        ).fetchall()


def patch(editor, project, etag, body, expected=200, *, headers=None, auth=True):
    return editor.request(
        "PATCH",
        project.path + "/timeline",
        expected,
        json=body,
        headers={**(headers or {}), **({"If-Match": etag} if etag else {})},
        auth=auth,
    )


def test_visibility_round_trips_at_the_compiled_revision_without_mutating_the_scene(editor):
    capability = editor.request("GET", CAPABILITY, auth=False)
    project = editor.project("Visibility with no camera motion")
    left = project.mutate("POST", OBJECTS, 201, json={**BOX, "position": [2, 0, 0]}).json()["id"]
    right = project.mutate("POST", OBJECTS, 201, json={**BOX, "position": [-2, 0, 0]}).json()["id"]
    group = project.mutate(
        "POST", f"{OBJECTS}/group", 201, json={"object_ids": [left, right]}
    ).json()["id"]
    project.mutate("PATCH", f"{OBJECTS}/{left}", json={"visible": False})
    canonical_objects = project.get(OBJECTS).json()
    canonical_rows = saved_rows(editor, project)
    legacy = project.get(COMPILED)
    before_etag = legacy.headers["etag"]
    assert "timeline" not in legacy.json() and read_timeline_row(editor, project) is None
    visibility = [
        track(group, key("shared", 2, False), key("show", 6, True), kind="group"),
        track(right, key("shared", 2, False), key("end", 8, True)),
        track(left, enabled=False),
    ]
    body = {"camera_progress": None, "duration_seconds": 8, "visibility_tracks": visibility}
    patch(editor, project, None, body, 428)
    patch(editor, project, before_etag, body, 401, auth=False)
    _, worker = issue(editor, "worker")
    patch(editor, project, before_etag, body, 401, headers=worker, auth=False)
    assert project.get(COMPILED).content == legacy.content
    assert read_timeline_row(editor, project) is None

    receipt = patch(editor, project, before_etag, body)
    assert capability.json()["version"] == 1
    assert capability.json()["visibility_tracks"] is True
    assert capability.headers["cache-control"] == "no-store"
    compiled = receipt.json()
    etag = receipt.headers["etag"]
    assert etag == f'"{compiled["revision"]}"'
    assert compiled["revision"] == legacy.json()["revision"] + 1
    assert compiled["timeline"] == {**body, "orientation": "legacy", "depth_of_field": "legacy"}
    assert compiled["position_segments"] == legacy.json()["position_segments"] == []
    persisted = read_timeline_row(editor, project)
    assert json.loads(persisted[0]) == compiled["timeline"]
    # The revision is shared; the scene, including the saved hidden child, is untouched.
    objects = project.get(OBJECTS)
    assert objects.headers["etag"] == etag
    assert objects.json() == canonical_objects
    assert saved_rows(editor, project) == canonical_rows
    assert "timeline" not in project.get().json()
    patch(editor, project, before_etag, {"visibility_tracks": []}, 409)
    patch(editor, project, etag, {"duration_seconds": 7}, 422)
    assert read_timeline_row(editor, project) == persisted
    editor.stop()
    editor.start()
    public = editor.request("GET", project.path + COMPILED, auth=False)
    assert public.headers["etag"] == etag and public.content == receipt.content
    assert saved_rows(editor, project) == canonical_rows


def test_visibility_rejects_malformed_and_foreign_targets_atomically(editor):
    project = editor.project()
    other = editor.project()
    foreign = other.mutate("POST", OBJECTS, 201, json=BOX).json()["id"]
    own = project.mutate("POST", OBJECTS, 201, json=BOX).json()["id"]
    light = project.mutate(
        "POST",
        OBJECTS,
        201,
        json={"light": {"type": "ambient", "color": "#ffffff", "intensity": 1}},
    ).json()["id"]
    asset = upload(editor, _png(), "png")
    sky = project.mutate(
        "POST", OBJECTS, 201, json={"skybox": True, "library_asset_id": asset["id"]}
    ).json()["id"]
    receipt = project.mutate("PATCH", "/timeline", json={"duration_seconds": 10})
    assert "visibility_tracks" not in receipt.json()["timeline"]
    etag = receipt.headers["etag"]
    row = read_timeline_row(editor, project)
    valid = track(own, key("x", 0, True))
    invalid = [
        [valid, track(foreign, key("x", 1, False))],
        [track("missing", key("x", 0, False))],
        [track(own, kind="group")],
        [track(light)],
        [track(sky)],
        [valid, valid],
        [valid, track(own, kind="group")],
        [track(own, key("x", 0, False), key("x", 1, True))],
        [track(own, key("x", 1, False), key("y", 1, True))],
        [track(own, key("x", 2, False), key("y", 1, True))],
        [track(own, key("x", -1, False))],
        [track(own, key("x", 12, False))],
        [track(own, key("x", "1", False))],
        [track(own, key("x", True, False))],
        [track(own, key("x", 1, "false"))],
        [track(own, key("x", 1, 0))],
        [track(own, {"id": "x", "time_seconds": 1})],
        [track(own, {**key("x", 1, False), "interpolation_to_next": "linear"})],
        [{**valid, "property": "opacityFactor"}],
        [{**valid, "enabled": 1}],
        [{**valid, "target": {**valid["target"], "project_id": project.id}}],
        [{**valid, "retired": True}],
        None,
    ]
    for value in invalid:
        patch(editor, project, etag, {"visibility_tracks": value, "duration_seconds": 11}, 422)
    patch(editor, project, etag, {"stale_visibility_tracks": [valid]}, 422)
    patch(editor, project, etag, {"retired_visibility_target_ids": [own]}, 422)
    patch(editor, other, other.get(COMPILED).headers["etag"], {"visibility_tracks": [valid]}, 422)
    assert read_timeline_row(editor, other) is None
    assert read_timeline_row(editor, project) == row
    reread = project.get(COMPILED)
    assert reread.content == receipt.content and reread.headers["etag"] == etag
    for id_ in (foreign, "missing"):
        rejection = patch(editor, project, etag, {"visibility_tracks": [track(id_)]}, 422)
        assert id_ not in rejection.text
        if id_ == foreign:
            foreign_error = rejection.json()
        else:
            assert rejection.json() == foreign_error


def test_visibility_removals_obey_the_existing_destructive_grant_and_reset(editor):
    project = editor.project()
    a = project.mutate("POST", OBJECTS, 201, json=BOX).json()["id"]
    b = project.mutate("POST", OBJECTS, 201, json=BOX).json()["id"]
    _, agent = issue(editor, "agent")
    _, destructive = issue(editor, "agent", allow_destructive=True)
    first = project.get(COMPILED)
    keys = [key("stay", 0, False), key("show", 1, True)]
    tracks = [track(a, *keys), track(b)]
    created = patch(
        editor,
        project,
        first.headers["etag"],
        {"visibility_tracks": tracks},
        headers=agent,
        auth=False,
    )
    etag = created.headers["etag"]
    for denied in ([track(a, keys[0]), track(b)], [track(a, *keys)], []):
        patch(editor, project, etag, {"visibility_tracks": denied}, 403, headers=agent, auth=False)
    assert project.get(COMPILED).content == created.content
    disabled = [track(a, *keys, enabled=False), track(b)]
    retained = patch(
        editor, project, etag, {"visibility_tracks": disabled}, headers=agent, auth=False
    )
    assert retained.json()["timeline"]["visibility_tracks"] == disabled
    emptied = patch(
        editor,
        project,
        retained.headers["etag"],
        {"visibility_tracks": [track(a), track(b)]},
        headers=destructive,
        auth=False,
    )
    assert emptied.json()["timeline"]["visibility_tracks"] == [track(a), track(b)]
    cleared = patch(editor, project, emptied.headers["etag"], {"visibility_tracks": []})
    assert "visibility_tracks" not in cleared.json()["timeline"]
    assert "visibility_tracks" not in json.loads(read_timeline_row(editor, project)[0])
    assert len(project.get(OBJECTS).json()) == 2
    patch(editor, project, cleared.headers["etag"], {"visibility_tracks": tracks})
    project.mutate("POST", "/reset")
    assert "timeline" not in project.get(COMPILED).json()
    assert read_timeline_row(editor, project) is None


def test_visibility_retains_deleted_targets_inert_even_if_a_proposal_reuses_the_id(editor):
    project = editor.project()
    own = project.mutate("POST", OBJECTS, 201, json=BOX).json()["id"]
    dead = project.mutate("POST", OBJECTS, 201, json=BOX).json()["id"]
    live_track = track(own, key("visible", 0, True))
    stale_track = track(dead, key("hide", 1, False))
    saved = project.mutate(
        "PATCH", "/timeline", json={"visibility_tracks": [live_track, stale_track]}
    )
    project.mutate("DELETE", f"{OBJECTS}/{dead}", 204)
    deleted = project.get(COMPILED)
    assert deleted.json()["timeline"]["visibility_tracks"] == [live_track]
    assert deleted.json()["timeline"]["stale_visibility_tracks"] == [stale_track]
    patch(editor, project, saved.headers["etag"], {"visibility_tracks": []}, 409)
    diff = new_diff(project)
    proposal = replace(editor, project, diff, add_model(dead)).json()
    project.mutate("POST", diff + "/apply", json={"revision": proposal["revision"]})
    assert any(obj["id"] == dead for obj in project.get(OBJECTS).json())
    readback = project.get(COMPILED)
    assert readback.json()["timeline"] == deleted.json()["timeline"]
    assert json.loads(read_timeline_row(editor, project)[0])["retired_visibility_target_ids"] == [
        dead
    ]
    etag = readback.headers["etag"]
    for changed in (track(dead, key("new", 1, False)), track(dead, key("hide", 1, True))):
        patch(editor, project, etag, {"visibility_tracks": [live_track, changed]}, 422)
    updated = patch(
        editor,
        project,
        etag,
        {"visibility_tracks": [track(own, key("visible", 0, False)), stale_track]},
    )
    assert updated.json()["timeline"]["stale_visibility_tracks"] == [stale_track]
    repaired = patch(editor, project, updated.headers["etag"], {"visibility_tracks": [live_track]})
    assert "stale_visibility_tracks" not in repaired.json()["timeline"]
    rebound = patch(editor, project, repaired.headers["etag"], {"visibility_tracks": [stale_track]})
    assert rebound.json()["timeline"]["visibility_tracks"] == [stale_track]


def test_ungroup_and_asset_removal_retire_only_their_own_visibility_targets(editor):
    project = editor.project()
    other = editor.project()
    asset = upload(editor)
    model = project.mutate("POST", OBJECTS, 201, json={"library_asset_id": asset["id"]}).json()
    own = project.mutate("POST", OBJECTS, 201, json=BOX).json()["id"]
    group = project.mutate(
        "POST", f"{OBJECTS}/group", 201, json={"object_ids": [model["id"], own]}
    ).json()["id"]
    a = track(group, key("group-hide", 2, False), kind="group")
    b = track(model["id"], key("model-hide", 2, False))
    c = track(own, key("own-show", 2, True))
    project.mutate("PATCH", "/timeline", json={"visibility_tracks": [a, b, c]})
    other_model = other.mutate("POST", OBJECTS, 201, json={"library_asset_id": asset["id"]}).json()[
        "id"
    ]
    d = track(other_model, key("other-hide", 3, False))
    other.mutate("PATCH", "/timeline", json={"visibility_tracks": [d]})
    project.mutate("POST", f"{OBJECTS}/{group}/ungroup", 204)
    ungrouped = project.get(COMPILED).json()["timeline"]
    assert ungrouped["visibility_tracks"] == [b, c]
    assert ungrouped["stale_visibility_tracks"] == [a]
    other_before = other.get(COMPILED).json()
    assert other_before["timeline"]["visibility_tracks"] == [d]

    editor.request("DELETE", f"/api/v1/library/{asset['id']}", 204)
    removed = project.get(COMPILED).json()["timeline"]
    assert removed["visibility_tracks"] == [c]
    assert removed["stale_visibility_tracks"] == [a, b]
    other_after = other.get(COMPILED).json()
    assert other_after["revision"] == other_before["revision"] + 1
    assert "visibility_tracks" not in other_after["timeline"]
    assert other_after["timeline"]["stale_visibility_tracks"] == [d]
    assert json.loads(read_timeline_row(editor, other)[0])["retired_visibility_target_ids"] == [
        other_model
    ]


@pytest.mark.skipif(
    not PREDECESSOR, reason="requires exact playback-only predecessor source archive"
)
def test_visibility_exact_predecessor_cannot_be_a_writable_rollback(editor):
    predecessor = Path(PREDECESSOR).resolve()
    project = editor.project()
    obj = project.mutate("POST", OBJECTS, 201, json=BOX).json()["id"]
    body = {"visibility_tracks": [track(obj, key("hide", 1, False))]}
    saved = project.mutate("PATCH", "/timeline", json=body)
    row = read_timeline_row(editor, project)
    canonical = saved_rows(editor, project)
    boot_source(editor, predecessor)
    assert editor.request("GET", CAPABILITY, auth=False).json() == {"version": 1}
    rolled_back = project.get(COMPILED)
    assert rolled_back.headers["etag"] == saved.headers["etag"]
    assert "visibility_tracks" not in rolled_back.json()["timeline"]
    patch(editor, project, rolled_back.headers["etag"], body, 422)
    assert read_timeline_row(editor, project) == row
    project.mutate("PATCH", "/motion", json={"default_speed": 2})
    assert read_timeline_row(editor, project) == row
    old_write = project.mutate("PATCH", "/timeline", json={"duration_seconds": 12})
    assert "visibility_tracks" not in json.loads(read_timeline_row(editor, project)[0])
    boot_source(editor, ROOT)
    readback = project.get(COMPILED)
    assert readback.headers["etag"] == old_write.headers["etag"]
    assert readback.json()["timeline"]["duration_seconds"] == 12
    assert "visibility_tracks" not in readback.json()["timeline"]
    assert saved_rows(editor, project) == canonical


def test_visibility_accepts_only_typed_native_entities_from_this_project(editor):
    project = editor.project("Native visibility")
    label = project.mutate(
        "POST", "/scene-text-labels", 201, json={"text": "Kitchen", "position": [1, 2, 3]}
    ).json()
    distance = project.mutate(
        "POST", "/distance-measurements", 201, json={"start": [0, 0, 0], "end": [1, 0, 0]}
    ).json()
    area = project.mutate(
        "POST", "/area-measurements", 201, json={"vertices": [[0, 0, 0], [1, 0, 0], [0, 0, 1]]}
    ).json()
    light = project.mutate(
        "POST",
        OBJECTS,
        201,
        json={"light": {"type": "ambient", "color": "#ffffff", "intensity": 1}},
    ).json()
    asset = upload(editor, _png(), "png")
    skybox = project.mutate(
        "POST", OBJECTS, 201, json={"skybox": True, "library_asset_id": asset["id"]}
    ).json()
    tracks = [
        track(entity["id"], key("hide", 1, False), key("show", 2, True), kind=kind)
        for kind, entity in (
            ("text_label", label),
            ("distance_measurement", distance),
            ("area_measurement", area),
            ("light", light),
            ("skybox", skybox),
        )
    ]
    other = editor.project()
    other.mutate("PATCH", "/timeline", 422, json={"visibility_tracks": tracks})
    receipt = project.mutate("PATCH", "/timeline", json={"visibility_tracks": tracks})
    compiled = project.get(COMPILED).json()["timeline"]
    assert compiled["visibility_tracks"] == receipt.json()["timeline"]["visibility_tracks"]
    assert [row["target"]["kind"] for row in compiled["visibility_tracks"]] == [
        "text_label",
        "distance_measurement",
        "area_measurement",
        "light",
        "skybox",
    ]
    project.mutate("DELETE", f"/scene-text-labels/{label['id']}", 204)
    after = project.get(COMPILED).json()["timeline"]
    assert after["stale_visibility_tracks"] == compiled["visibility_tracks"][:1]
    assert after["visibility_tracks"] == compiled["visibility_tracks"][1:]


@pytest.mark.skipif(
    not os.environ.get("CP_NATIVE_VISIBILITY_PREDECESSOR"), reason="requires the exact #523 base"
)
def test_native_visibility_is_readable_by_the_exact_predecessor(editor):
    predecessor = Path(os.environ["CP_NATIVE_VISIBILITY_PREDECESSOR"]).resolve()
    project = editor.project("Native Visibility rollback")
    mesh = project.mutate("POST", OBJECTS, 201, json=BOX).json()
    label = project.mutate(
        "POST", "/scene-text-labels", 201, json={"text": "Label", "position": [1, 2, 3]}
    ).json()
    legacy = track(mesh["id"], key("legacy-hide", 1, False))
    native = track(label["id"], key("native-hide", 1, False), kind="text_label")
    timeline = project.mutate(
        "PATCH", "/timeline", json={"visibility_tracks": [native, legacy]}
    ).json()["timeline"]
    row = read_timeline_row(editor, project)

    boot_source(editor, predecessor)
    assert project.get().status_code == 200
    assert project.get(COMPILED).json()["timeline"]["visibility_tracks"] == [legacy]
    project.mutate("PATCH", "/timeline", 422, json={"duration_seconds": 12})
    assert read_timeline_row(editor, project) == row

    boot_source(editor, ROOT)
    assert project.get(COMPILED).json()["timeline"] == timeline
