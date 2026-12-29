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
