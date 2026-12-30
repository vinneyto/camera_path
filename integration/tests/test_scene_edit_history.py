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
