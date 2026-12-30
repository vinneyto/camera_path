import os
from pathlib import Path

import pytest
from conftest import ROOT
from test_api_keys import issue
from test_timeline_rollout import boot_source, read_timeline_row


def test_fade_track_uses_saved_mesh_and_project_revision(editor):
    project = editor.project("Fade-in")
    mesh = project.mutate(
        "POST", "/scene-objects", 201, json={"primitive": '{"type":"cube"}'}
    ).json()
    target = {"kind": "placement", "id": mesh["id"]}
    fade = {
        "kind": "fade_in",
        "target": target,
        "start_seconds": 2,
        "duration_seconds": 4,
        "enabled": True,
    }

    project.mutate("PATCH", "/timeline", 422, json={"fade_in_tracks": [fade, fade]})
    project.mutate(
        "PATCH",
        "/timeline",
        422,
        json={"fade_in_tracks": [{**fade, "target": {**target, "id": "foreign"}}]},
    )
    saved = project.mutate("PATCH", "/timeline", json={"fade_in_tracks": [fade]})
    assert saved.json()["timeline"]["fade_in_tracks"] == [fade]
    project.mutate("PATCH", "/timeline", 422, json={"duration_seconds": 5})
    _, agent = issue(editor, "agent", allow_destructive=False)
    editor.request(
        "PATCH",
        project.path + "/timeline",
        403,
        headers={**agent, "If-Match": saved.headers["etag"]},
        json={"fade_in_tracks": []},
    )
    assert project.get("/scene-objects").json() == [mesh]
    project.mutate("DELETE", f"/scene-objects/{mesh['id']}", 204)
    compiled = project.get("/trajectory/compiled").json()["timeline"]
    assert "fade_in_tracks" not in compiled
    assert compiled["stale_fade_in_tracks"] == [fade]


def test_drop_track_defaults_and_preserves_fade_and_native_visibility(editor):
    advertised = editor.request("GET", "/api/v1/capabilities/project-timeline", auth=False).json()
    assert advertised["native_visibility_tracks"] is True
    assert advertised["drop_in_tracks"] is True
    project = editor.project("Drop-in")
    mesh = project.mutate(
        "POST", "/scene-objects", 201, json={"primitive": '{"type":"cube"}'}
    ).json()
    target = {"kind": "placement", "id": mesh["id"]}
    interval = {"target": target, "start_seconds": 2, "duration_seconds": 3}
    fade = {"kind": "fade_in", **interval}
    drop = {"kind": "drop_in", "distance_metres": 3, **interval}
    label = project.mutate(
        "POST", "/scene-text-labels", 201, json={"text": "Label", "position": [1, 2, 3]}
    ).json()
    written = project.mutate(
        "PATCH",
        "/timeline",
        json={
            "fade_in_tracks": [fade],
            "visibility_tracks": [
                {
                    "property": "visible",
                    "target": {"kind": "text_label", "id": label["id"]},
                    "keys": [{"id": "hide", "time_seconds": 2, "value": False}],
                }
            ],
        },
    ).json()
    project.mutate(
        "PATCH", "/timeline", 422, json={"drop_in_tracks": [{**drop, "direction": [0, 0, 0]}]}
    )
    result = project.mutate("PATCH", "/timeline", json={"drop_in_tracks": [drop]}).json()
    assert result["timeline"]["drop_in_tracks"] == [
        {**drop, "enabled": True, "direction": [0, 1, 0]}
    ]
    assert result["timeline"]["fade_in_tracks"] == [{**fade, "enabled": True}]
    assert result["timeline"]["visibility_tracks"] == written["timeline"]["visibility_tracks"]
    assert project.get("/trajectory/compiled").json()["timeline"] == result["timeline"]
    assert project.get("/scene-objects").json() == [mesh]


def test_group_explode_has_independent_keys_and_requires_destructive_grant(editor):
    project = editor.project("Independent group effects")
    objects = [
        project.mutate(
            "POST",
            "/scene-objects",
            201,
            json={"primitive": '{"type":"cube"}', "position": [x, 0, 0]},
        ).json()
        for x in (-1, 1)
    ]
    group = project.mutate(
        "POST", "/scene-objects/group", 201, json={"object_ids": [o["id"] for o in objects]}
    ).json()
    canonical = project.get("/scene-objects").json()
    target = {"kind": "group", "id": group["id"]}
    explode = {
        "kind": "explode",
        "target": target,
        "keys": [
            {"id": "zero", "time_seconds": 0, "spread_metres": 0},
            {"id": "expanded", "time_seconds": 2, "spread_metres": 1},
            {"id": "again", "time_seconds": 4, "spread_metres": 0},
        ],
    }
    common = {"target": target, "start_seconds": 0, "duration_seconds": 2}
    saved = project.mutate(
        "PATCH",
        "/timeline",
        json={
            "fade_in_tracks": [{"kind": "fade_in", **common}],
            "drop_in_tracks": [{"kind": "drop_in", "distance_metres": 2, **common}],
            "explode_tracks": [explode],
        },
    )
    compiled = saved.json()
    assert compiled["total_length"] == 0
    assert len(compiled["timeline"]["explode_tracks"][0]["keys"]) == 3
    assert compiled["timeline"]["explode_tracks"][0]["keys"][0]["interpolation_to_next"] == "linear"
    assert compiled == project.get("/trajectory/compiled").json()

    without_key = {**explode, "keys": explode["keys"][:1]}
    _, agent = issue(editor, "agent", allow_destructive=False)
    editor.request(
        "PATCH",
        project.path + "/timeline",
        403,
        headers={**agent, "If-Match": saved.headers["etag"]},
        json={"explode_tracks": [without_key]},
    )
    updated = project.mutate("PATCH", "/timeline", json={"explode_tracks": [without_key]}).json()
    for field in ("fade_in_tracks", "drop_in_tracks"):
        assert updated["timeline"][field] == compiled["timeline"][field]
    assert project.get("/scene-objects").json() == canonical


def test_fade_interval_can_end_at_the_exact_decimal_clock_endpoint(editor):
    project = editor.project("Decimal fade")
    mesh = project.mutate(
        "POST", "/scene-objects", 201, json={"primitive": '{"type":"cube"}'}
    ).json()
    fade = {
        "kind": "fade_in",
        "target": {"kind": "placement", "id": mesh["id"]},
        "start_seconds": 0.1,
        "duration_seconds": 0.2,
    }
    result = project.mutate(
        "PATCH", "/timeline", json={"duration_seconds": 0.3, "fade_in_tracks": [fade]}
    )
    assert result.json()["timeline"]["duration_seconds"] == 0.3
    project.mutate("PATCH", "/timeline", 422, json={"duration_seconds": 0.2999})


def test_timeline_write_preserves_unknown_future_fields(editor):
    import json
    import sqlite3

    project = editor.project("Future timeline")
    project.mutate("PATCH", "/timeline", json={"duration_seconds": 7})
    with sqlite3.connect(editor.directory / "db.sqlite3") as database:
        data = {"duration_seconds": 7, "future_tracks": [{"opaque": "retained"}]}
        database.execute(
            "UPDATE project_timelines SET data = ? WHERE project_id = ?",
            (json.dumps(data), project.id),
        )
    assert project.get("/trajectory/compiled").json()["timeline"]["duration_seconds"] == 7
    result = project.mutate("PATCH", "/timeline", 422, json={"duration_seconds": 8})
    assert "newer Camera Path API" in result.text
    with sqlite3.connect(editor.directory / "db.sqlite3") as database:
        stored = database.execute(
            "SELECT data FROM project_timelines WHERE project_id = ?", (project.id,)
        ).fetchone()
    assert json.loads(stored[0]) == data


def test_annotation_fades_have_typed_targets_and_retain_both_envelopes(editor):
    project = editor.project("Annotation fades")
    label = project.mutate(
        "POST", "/scene-text-labels", 201, json={"text": "Kitchen", "position": [1, 2, 3]}
    ).json()
    target = {"kind": "text_label", "id": label["id"]}
    start = {"kind": "fade_in", "target": target, "start_seconds": 0, "duration_seconds": 2}
    finish = {"kind": "fade_out", "target": target, "start_seconds": 4, "duration_seconds": 2}
    wrote = project.mutate(
        "PATCH", "/timeline", json={"fade_in_tracks": [start], "fade_out_tracks": [finish]}
    ).json()
    loaded = project.get("/trajectory/compiled").json()["timeline"]
    assert loaded["fade_in_tracks"] == wrote["timeline"]["fade_in_tracks"]
    assert loaded["fade_out_tracks"] == wrote["timeline"]["fade_out_tracks"]
    for kind in ("placement", "group", "light", "skybox"):
        project.mutate(
            "PATCH",
            "/timeline",
            422,
            json={"fade_out_tracks": [{**finish, "target": {**target, "kind": kind}}]},
        )
    project.mutate("DELETE", f"/scene-text-labels/{label['id']}", 204)
    retired = project.get("/trajectory/compiled").json()["timeline"]
    assert retired["stale_fade_in_tracks"] == loaded["fade_in_tracks"]
    assert retired["stale_fade_out_tracks"] == loaded["fade_out_tracks"]
    assert "fade_in_tracks" not in retired and "fade_out_tracks" not in retired


@pytest.mark.skipif(
    not os.environ.get("CP_NATIVE_FADE_PREDECESSOR"), reason="requires the exact #523 source"
)
def test_native_fade_is_readable_by_the_exact_predecessor(editor):
    predecessor = Path(os.environ["CP_NATIVE_FADE_PREDECESSOR"]).resolve()
    project = editor.project("Native fade rollback")
    label = project.mutate(
        "POST", "/scene-text-labels", 201, json={"text": "Kitchen", "position": [1, 2, 3]}
    ).json()
    mesh = project.mutate(
        "POST", "/scene-objects", 201, json={"primitive": '{"type":"cube"}'}
    ).json()
    targets = [{"kind": "text_label", "id": label["id"]}, {"kind": "placement", "id": mesh["id"]}]
    fades = [
        {"kind": "fade_in", "target": target, "start_seconds": 0, "duration_seconds": 2}
        for target in targets
    ]
    visibility = [
        {
            "property": "visible",
            "target": targets[0],
            "keys": [{"id": "show", "time_seconds": 1, "value": True}],
        }
    ]
    timeline = project.mutate(
        "PATCH", "/timeline", json={"visibility_tracks": visibility, "fade_in_tracks": fades}
    ).json()["timeline"]
    row = read_timeline_row(editor, project)

    boot_source(editor, predecessor)
    assert project.get().status_code == 200
    old = project.get("/trajectory/compiled").json()["timeline"]
    assert old["fade_in_tracks"] == timeline["fade_in_tracks"][1:]
    assert old["visibility_tracks"] == timeline["visibility_tracks"]
    project.mutate("PATCH", "/timeline", 422, json={"duration_seconds": 12})
    assert read_timeline_row(editor, project) == row

    boot_source(editor, ROOT)
    assert project.get("/trajectory/compiled").json()["timeline"] == timeline
