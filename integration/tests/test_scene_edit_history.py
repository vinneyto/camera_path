"""Operation history through the published API, including restart and stale writes."""

from test_api_keys import issue

HISTORY = "/scene-history"
OBJECTS = "/scene-objects"
BOX = {"primitive": '{"type":"cube"}'}


def replay(project, direction, expected=200, **extra):
    row = project.get(HISTORY).json()[direction][0]
    return project.mutate(
        "POST",
        HISTORY + "/replay",
        expected,
        json={"entry_id": row["id"], "direction": direction},
        **extra,
    )


def test_reset_retires_both_stacks_and_stale_replay_after_restart(editor):
    p = editor.project()
    p.mutate("POST", OBJECTS, 201, json=BOX)
    p.mutate("POST", OBJECTS, 201, json=BOX)
    redo = replay(p, "undo").json()["redo"][0]
    p.mutate("POST", "/reset")
    editor.stop()
    editor.start()
    assert p.get(HISTORY).json() == {"revision": 4, "undo": [], "redo": []}
    p.mutate("POST", HISTORY + "/replay", 409, json={"entry_id": redo["id"], "direction": "redo"})
    assert p.get(OBJECTS).json() == []


def test_mixed_pipeline_apply_is_atomic_history_boundary(editor):
    from uuid import uuid4

    from test_comment_scene_diff import add_model, new_diff, replace
    from test_comment_trajectory_proposal import pipeline

    p = editor.project()
    obj = p.mutate("POST", OBJECTS, 201, json=BOX).json()
    undo = p.get(HISTORY).json()["undo"][0]
    diff = new_diff(p)
    job = pipeline(p.id)
    placement = add_model(str(uuid4()))
    missing = {"op": "delete_model", "object_id": str(uuid4())}
    draft = replace(editor, p, diff, job, placement, missing).json()
    p.mutate("POST", diff + "/apply", 409, json={"revision": draft["revision"]})
    assert p.get(HISTORY).json()["undo"] == [undo]
    editor.request("GET", f"/api/v1/jobs/{job['job_id']}", 404)

    draft = replace(editor, p, diff, job, placement, revision=draft["revision"]).json()
    p.mutate("POST", diff + "/apply", json={"revision": draft["revision"]})
    assert p.get(HISTORY).json()["undo"] == []
    assert p.get(HISTORY).json()["redo"] == []
    assert len(p.get(OBJECTS).json()) == 2
    assert editor.request("GET", f"/api/v1/jobs/{job['job_id']}").json()["status"] == "draft"

    # A pipeline-only change has no scene effect to accidentally skip.
    p.mutate("PATCH", f"{OBJECTS}/{obj['id']}", json={"name": "Move label"})
    previous_edit = p.get(HISTORY).json()["undo"]
    pipeline_only = new_diff(p)
    draft = replace(editor, p, pipeline_only, pipeline(p.id)).json()
    p.mutate("POST", pipeline_only + "/apply", json={"revision": draft["revision"]})
    assert p.get(HISTORY).json()["undo"] == previous_edit


def test_scene_history_replays_group_atomically_and_survives_restart(editor):
    p = editor.project()
    other = editor.project()
    assert p.get(HISTORY).json() == {"revision": 0, "undo": [], "redo": []}
    first = p.mutate("POST", OBJECTS, 201, json=BOX).json()
    second = p.mutate("POST", OBJECTS, 201, json={**BOX, "position": [1, 0, 0]}).json()
    before = p.get(OBJECTS).json()
    p.mutate("POST", OBJECTS + "/group", 201, json={"object_ids": [first["id"], second["id"]]})
    after = p.get(OBJECTS).json()
    stack = p.get(HISTORY).json()
    assert len(stack["undo"]) == 3 and not stack["redo"]
    assert other.get(HISTORY).json()["undo"] == []

    result = replay(p, "undo")
    assert result.json()["redo"] == stack["undo"][:1]
    assert result.headers["etag"] == '"4"'
    assert p.get(OBJECTS).json() == before

    editor.stop()
    editor.start()
    assert p.get(HISTORY).json() == result.json()
    assert replay(p, "redo").headers["etag"] == '"5"'
    assert p.get(OBJECTS).json() == after


def test_scene_history_has_exact_head_and_current_permissions(editor):
    p = editor.project()
    item = p.mutate("POST", OBJECTS, 201, json=BOX).json()
    path = f"{OBJECTS}/{item['id']}"
    next_id = p.get(HISTORY).json()["undo"][0]["id"]
    editor.request("GET", p.path + HISTORY, 401, auth=False)
    _, agent = issue(editor, "agent")
    assert (
        editor.request("GET", p.path + HISTORY, auth=False, headers=agent).json()
        == p.get(HISTORY).json()
    )
    editor.request(
        "POST",
        p.path + HISTORY + "/replay",
        403,
        auth=False,
        headers={**agent, "If-Match": '"1"'},
        json={"direction": "undo", "entry_id": next_id},
    )
    p.mutate("PATCH", path, json={"visible": False})
    latest = p.get(HISTORY).json()
    editor.request(
        "POST",
        p.path + HISTORY + "/replay",
        409,
        headers={"If-Match": '"1"'},
        json={"direction": "undo", "entry_id": next_id},
    )
    p.mutate("POST", HISTORY + "/replay", 409, json={"direction": "undo", "entry_id": next_id})
    assert p.get(HISTORY).json() == latest
    replay(p, "undo")
    assert p.get(OBJECTS).json()[0]["visible"] is True
    p.mutate("PATCH", path, json={"visible": True})  # no-op does not clear redo
    assert len(p.get(HISTORY).json()["redo"]) == 1
    p.mutate("PATCH", path, json={"name": "New edit"})
    assert p.get(HISTORY).json()["redo"] == []


def test_scene_history_replays_applied_proposal_without_changing_threads(editor):
    from uuid import uuid4

    from test_comment_scene_diff import add_model, new_diff, replace

    p = editor.project()
    diff = new_diff(p)
    unrelated = new_diff(p)
    initial = p.get(HISTORY).json()["undo"]
    thread = diff.removesuffix("/scene-diff")
    messages = p.get(thread).json()
    draft_pins = p.get("/comment-pins").json()
    draft = replace(editor, p, diff, add_model(str(uuid4())), add_model(str(uuid4()))).json()
    assert p.get(HISTORY).json()["undo"] == initial
    p.mutate("POST", diff + "/apply", json={"revision": draft["revision"]})
    applied = p.get(OBJECTS).json()
    pins = p.get("/comment-pins").json()
    other = p.get(unrelated).json()
    assert len(applied) == 2
    assert len(p.get(HISTORY).json()["undo"]) == len(initial) + 1
    assert p.get(diff).json()["state"] == "applied"

    replay(p, "undo")
    assert p.get(OBJECTS).json() == []
    assert p.get(diff).json()["state"] == "draft"
    assert p.get(diff).json()["operations"] == draft["operations"]
    assert p.get("/comment-pins").json() == draft_pins
    assert p.get(thread).json() == messages
    assert p.get(unrelated).json() == other
    replay(p, "redo")
    assert p.get(OBJECTS).json() == applied
    assert p.get(diff).json()["state"] == "applied"
    assert p.get("/comment-pins").json() == pins
    assert p.get(unrelated).json() == other


def test_undo_restores_structural_preview_for_redo_and_reapply(editor):
    from uuid import uuid4

    from test_comment_scene_diff import new_diff, replace
    from test_comment_scene_groups import group

    p = editor.project()
    first = p.mutate("POST", OBJECTS, 201, json=BOX).json()
    second = p.mutate("POST", OBJECTS, 201, json={**BOX, "position": [3, 0, 0]}).json()
    saved = p.get(OBJECTS).json()
    diff = new_diff(p)
    draft = replace(editor, p, diff, group(str(uuid4()), first["id"], second["id"])).json()
    p.mutate("POST", diff + "/apply", json={"revision": draft["revision"]})
    applied = p.get(OBJECTS).json()

    restored_at = replay(p, "undo").json()["revision"]
    assert p.get(OBJECTS).json() == saved
    restored = p.get(diff).json()
    assert restored["state"] == "draft"
    assert restored["projection"] == {**draft["projection"], "scene_revision": restored_at}
    replay(p, "redo")
    assert p.get(OBJECTS).json() == applied
    replay(p, "undo")
    restored = p.get(diff).json()
    p.mutate("POST", diff + "/apply", json={"revision": restored["revision"]})
    assert p.get(OBJECTS).json() == applied
    assert p.get(HISTORY).json()["redo"] == []


def test_undo_restores_object_without_resurrecting_deleted_thread(editor):
    from test_comment_scene_diff import new_diff

    p = editor.project()
    obj = p.mutate("POST", OBJECTS, 201, json=BOX).json()
    pin = new_diff(p, scene_object_id=obj["id"]).removesuffix("/thread/scene-diff")
    p.mutate("DELETE", f"{OBJECTS}/{obj['id']}", 204)
    p.mutate("DELETE", pin, 204)
    replay(p, "undo")
    assert p.get(OBJECTS).json() == [obj]
    assert p.get("/comment-pins").json() == []
    replay(p, "redo")
    assert p.get(OBJECTS).json() == []
    assert p.get("/comment-pins").json() == []


def test_timeline_replay_checks_directional_removal_for_agent(editor):
    from conftest import Project
    from test_project_timeline import progress

    project_id = editor.request(
        "POST", "/api/v1/projects", 201, json={"name": "Timeline", "timeline_duration_seconds": 10}
    ).json()["id"]
    p = Project(editor, project_id)
    _, agent = issue(editor, "agent")

    def as_agent(direction, expected=200):
        entry = p.get(HISTORY).json()[direction][0]
        return editor.request(
            "POST",
            p.path + HISTORY + "/replay",
            expected,
            auth=False,
            headers={**agent, "If-Match": p.get().headers["etag"]},
            json={"entry_id": entry["id"], "direction": direction},
        )

    p.mutate("PATCH", "/timeline", json={"duration_seconds": 12})
    as_agent("undo")
    assert p.get("/trajectory/compiled").json()["timeline"]["duration_seconds"] == 10
    as_agent("redo")
    assert p.get("/trajectory/compiled").json()["timeline"]["duration_seconds"] == 12
    p.mutate("PATCH", "/timeline", json={"camera_progress": progress()})
    head = p.get(HISTORY).json()
    as_agent("undo", 403)  # This direction removes the track and its keys.
    assert p.get(HISTORY).json() == head
    replay(p, "undo")
    as_agent("redo")  # The same entry adds keys in this direction.
    assert p.get("/trajectory/compiled").json()["timeline"]["camera_progress"] == progress()
