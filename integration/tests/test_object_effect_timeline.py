from test_api_keys import issue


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
