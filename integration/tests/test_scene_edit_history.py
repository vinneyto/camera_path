"""Operation history through the published API, including restart and stale writes."""

import json
import sqlite3
from contextlib import closing, contextmanager
from copy import copy
from uuid import uuid4

import pytest
from conftest import Backend, Project
from test_api_keys import issue
from test_project_timeline import scene_point

HISTORY = "/scene-history"
OBJECTS = "/scene-objects"
BOX = {"primitive": '{"type":"cube"}'}
COMPILED = "/trajectory/compiled"


@pytest.fixture(scope="module")
def history_editor(tmp_path_factory):
    backend = Backend(tmp_path_factory.mktemp("scene-history"))
    try:
        backend.setup()
        backend.login()
        yield backend
    finally:
        backend.close()


@contextmanager
def independent_scene_write(project):
    # This fixture has one editor account. Simulate a canonical writer outside
    # its stack, using only the disposable SQLite database owned by the test.
    path = project.backend.directory / "db.sqlite3"
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("BEGIN IMMEDIATE")
        yield db
        db.execute("UPDATE projects SET revision=revision+1 WHERE id=?", (project.id,))


def replace_placement(project, placement_id):
    with independent_scene_write(project) as db:
        scope = (project.id, placement_id)
        db.execute(
            "CREATE TEMP TABLE replacement AS SELECT * FROM scene_objects"
            " WHERE project_id=? AND id=?",
            scope,
        )
        db.execute("UPDATE replacement SET incarnation=?", (str(uuid4()),))
        deleted = db.execute("DELETE FROM scene_objects WHERE project_id=? AND id=?", scope)
        assert deleted.rowcount == 1
        db.execute("INSERT INTO scene_objects SELECT * FROM replacement")


def append_root(project, example):
    placement_id = str(uuid4())
    with independent_scene_write(project) as db:
        db.execute(
            "CREATE TEMP TABLE pending_append AS SELECT * FROM scene_objects"
            " WHERE project_id=? AND id=?",
            (project.id, example),
        )
        db.execute(
            "UPDATE pending_append SET id=?, incarnation=?, parent_id=NULL,"
            " sort_order=(SELECT COUNT(*) FROM scene_objects WHERE project_id=?)",
            (placement_id, str(uuid4()), project.id),
        )
        db.execute("INSERT INTO scene_objects SELECT * FROM pending_append")
    return placement_id


def forget_parent_evidence(project, direction):
    # Emulate history saved by 0088-era code, with placement incarnation but no
    # parent evidence. Do not assign original lifetimes from current public IDs.
    entry = project.get(HISTORY).json()[direction][0]["id"]
    scope = (project.id, entry)
    with closing(sqlite3.connect(project.backend.directory / "db.sqlite3")) as db, db:
        (raw,) = db.execute(
            "SELECT operations FROM scene_edit_history WHERE project_id=? AND revision=?", scope
        ).fetchone()
        operations = json.loads(raw)
        for operation in operations:
            operation.pop("before_parent_incarnation", None)
            operation.pop("after_parent_incarnation", None)
        db.execute(
            "UPDATE scene_edit_history SET operations=? WHERE project_id=? AND revision=?",
            (json.dumps(operations), *scope),
        )


def snapshot(project, *resources):
    canonical = project.get()
    revision = canonical.headers["etag"]
    history = project.get(HISTORY)
    assert history.headers["etag"] == revision == f'"{history.json()["revision"]}"'
    result = [canonical.json(), history.json()]
    for resource in resources:
        response = project.get(resource)
        assert response.headers["etag"] == revision
        result.append(response.json())
    return revision, result


def replay(project, direction, expected=200, **extra):
    row = project.get(HISTORY).json()[direction][0]
    return project.mutate(
        "POST",
        HISTORY + "/replay",
        expected,
        json={"entry_id": row["id"], "direction": direction},
        **extra,
    )


def test_scene_history_is_isolated_between_editors(editor):
    first = editor.project()
    second_editor = copy(editor)
    second_editor.email = "history-peer@example.test"
    second = Project(second_editor, first.id)
    db_path = editor.directory / "db.sqlite3"
    with closing(sqlite3.connect(db_path)) as db:
        first_identity = db.execute(
            "SELECT username, user_id, credential_version FROM editors WHERE id='editor'"
        ).fetchone()
    second_identity = (second_editor.email, str(uuid4()), str(uuid4()))
    identities = {first: first_identity, second: second_identity}

    def as_editor(project):
        # The application has one editor login slot. Switch the account in the
        # fixture DB while keeping each user's own identity and HTTP session.
        with closing(sqlite3.connect(db_path)) as db, db:
            db.execute(
                "UPDATE editors SET username=?, user_id=?, credential_version=? WHERE id='editor'",
                identities[project],
            )
        return project

    as_editor(second)
    second_editor.login()
    session = "/api/v1/auth/session"
    assert second_editor.request("GET", session).json()["user_id"] == second_identity[1]
    as_editor(first)
    assert editor.request("GET", session).json()["user_id"] == first_identity[1]

    def read_both():
        return snapshot(as_editor(first), OBJECTS), snapshot(as_editor(second), OBJECTS)

    peer_box = as_editor(second).mutate("POST", OBJECTS, 201, json=BOX).json()
    (peer_creation,) = second.get(HISTORY).json()["undo"]
    second.mutate("PATCH", f"{OBJECTS}/{peer_box['id']}", json={"visible": False})
    (peer_redo,) = replay(second, "undo").json()["redo"]

    as_editor(first).mutate("POST", OBJECTS, 201, json=BOX)
    first_history = first.get(HISTORY).json()
    (first_entry,) = first_history["undo"]
    assert first_history["redo"] == []
    peer_history = {
        "revision": first_history["revision"],
        "undo": [peer_creation],
        "redo": [peer_redo],
    }
    assert as_editor(second).get(HISTORY).json() == peer_history

    before = read_both()
    as_editor(second).mutate(
        "POST", HISTORY + "/replay", 409, json={"entry_id": first_entry["id"], "direction": "undo"}
    )
    assert read_both() == before

    own_undo = replay(as_editor(first), "undo").json()
    revision = first_history["revision"] + 1
    assert own_undo == {"revision": revision, "undo": [], "redo": [first_entry]}
    assert first.get(OBJECTS).json() == [peer_box]
    assert as_editor(second).get(HISTORY).json() == {**peer_history, "revision": revision}

    before = read_both()
    as_editor(second).mutate(
        "POST", HISTORY + "/replay", 409, json={"entry_id": first_entry["id"], "direction": "redo"}
    )
    assert read_both() == before


def test_scene_history_rolls_back_partial_redo(editor):
    p = editor.project()
    first = p.mutate("POST", OBJECTS, 201, json=BOX).json()
    second = p.mutate("POST", OBJECTS, 201, json={**BOX, "position": [1, 0, 0]}).json()
    ungrouped = p.get(OBJECTS).json()
    previous = p.get(HISTORY).json()
    group = p.mutate(
        "POST", OBJECTS + "/group", 201, json={"object_ids": [first["id"], second["id"]]}
    ).json()
    grouped = p.get(OBJECTS).json()
    assert {obj["id"]: obj["parent_id"] for obj in grouped} == {
        group["id"]: None,
        first["id"]: group["id"],
        second["id"]: group["id"],
    }
    applied = p.get(HISTORY).json()
    entry, *older = applied["undo"]
    assert older == previous["undo"]
    assert applied["redo"] == []

    undone = replay(p, "undo").json()
    assert undone == {"revision": applied["revision"] + 1, "undo": older, "redo": [entry]}
    assert p.get(OBJECTS).json() == ungrouped
    before = snapshot(p, OBJECTS)
    path = p.path + HISTORY + "/replay"
    payload = {"entry_id": entry["id"], "direction": "redo"}
    headers = {"If-Match": before[0]}

    db_path = editor.directory / "db.sqlite3"
    with closing(sqlite3.connect(db_path)) as db, db:
        # The group is absent before Redo. The trigger only fires once the
        # transaction has inserted it and is about to reparent a child.
        db.execute("""
            CREATE TRIGGER reject_history_reparent BEFORE UPDATE OF parent_id ON scene_objects
            WHEN OLD.parent_id IS NULL AND EXISTS (
                SELECT 1 FROM scene_objects AS parent
                WHERE parent.project_id = OLD.project_id AND parent.id = NEW.parent_id
            )
            BEGIN SELECT RAISE(ABORT, 'fixture rejects reparent after group insert'); END
        """)
    try:
        failure = editor.request("POST", path, 409, headers=headers, json=payload)
        assert failure.json()["code"] == "revision_conflict"
        assert snapshot(p, OBJECTS) == before
    finally:
        with closing(sqlite3.connect(db_path)) as db, db:
            db.execute("DROP TRIGGER reject_history_reparent")

    restored = editor.request("POST", path, headers=headers, json=payload)
    revision = undone["revision"] + 1
    expected = {**applied, "revision": revision}
    assert restored.json() == expected
    after = snapshot(p, OBJECTS)
    etag, (_, history, scene) = after
    assert etag == restored.headers["etag"] == f'"{revision}"'
    assert history == expected
    assert scene == grouped

    p.mutate("POST", HISTORY + "/replay", 409, json=payload)
    assert snapshot(p, OBJECTS) == after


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


@pytest.mark.parametrize("legacy", [False, True])
def test_scene_history_replays_group_atomically_and_survives_restart(history_editor, legacy):
    p = history_editor.project()
    other = history_editor.project()
    assert p.get(HISTORY).json() == {"revision": 0, "undo": [], "redo": []}
    first = p.mutate("POST", OBJECTS, 201, json=BOX).json()
    second = p.mutate("POST", OBJECTS, 201, json={**BOX, "position": [1, 0, 0]}).json()
    before = p.get(OBJECTS).json()
    p.mutate("POST", OBJECTS + "/group", 201, json={"object_ids": [first["id"], second["id"]]})
    stack = p.get(HISTORY).json()
    assert len(stack["undo"]) == 3 and not stack["redo"]
    assert other.get(HISTORY).json()["undo"] == []

    independent_id = append_root(p, first["id"])
    after = p.get(OBJECTS).json()
    assert after[-1]["id"] == independent_id and after[-1]["parent_id"] is None
    if legacy:
        forget_parent_evidence(p, "undo")  # The same entry records the group's lifetime.
    result = replay(p, "undo")
    assert result.json()["redo"] == stack["undo"][:1]
    assert result.headers["etag"] == '"5"'
    assert p.get(OBJECTS).json() == [*before, {**after[-1], "sort_order": len(before)}]

    history_editor.stop()
    history_editor.start()
    assert p.get(HISTORY).json() == result.json()
    assert replay(p, "redo").headers["etag"] == '"6"'
    assert p.get(OBJECTS).json() == after


@pytest.mark.parametrize("case", ["undo-detach", "redo-reparent", "redo-from-parent", "legacy"])
def test_replay_rejects_unproven_parent_edges(history_editor, case):
    p = history_editor.project()
    old_parent = p.mutate("POST", OBJECTS, 201, json=BOX).json()["id"]
    new_parent = p.mutate("POST", OBJECTS, 201, json=BOX).json()["id"]
    child = p.mutate("POST", OBJECTS, 201, json={**BOX, "parent_id": old_parent}).json()["id"]
    suffix = f"{OBJECTS}/{child}"
    reparent = case.startswith("redo")
    p.mutate("PATCH", suffix, json={"parent_id": new_parent if reparent else None})
    direction = "undo"
    if reparent:
        replay(p, "undo")
        direction = "redo"
    if case == "legacy":
        forget_parent_evidence(p, direction)
    else:
        scene_before = p.get(OBJECTS).json()
        replace_placement(p, new_parent if case == "redo-reparent" else old_parent)
        assert p.get(OBJECTS).json() == scene_before  # Public ID and visible payload are identical.

    before = snapshot(p, OBJECTS)
    replay(p, direction, 409)
    assert snapshot(p, OBJECTS) == before


@pytest.mark.parametrize(
    ("field", "kind", "value_field", "point_kind", "position_field"),
    [
        ("aim", "camera_aim", "aim", "look_at_point", "target_position"),
        ("depth_of_field", "depth_of_field", "focus", "scene_point", "focus_position"),
    ],
)
def test_replay_rejects_new_missing_seconds_point_but_keeps_retained_key(
    history_editor, field, kind, value_field, point_kind, position_field
):
    p = history_editor.project()
    stale_point = scene_point(p, "Stale")
    live_point = scene_point(p, "Live")

    def key(id_, time, point):
        return {
            "id": id_,
            "time_seconds": time,
            value_field: {"kind": point_kind, "scene_point_id": point},
        }

    stale = key("stale", 1, stale_point)
    added = key("added", 2, live_point)

    def patch(*keys, status=200):
        return p.mutate("PATCH", "/timeline", status, json={field: {"kind": kind, "keys": keys}})

    patch(stale)
    p.mutate("DELETE", f"/scene-points/{stale_point}", 204)
    patch(stale, added)
    initial_keys = p.get(COMPILED).json()["timeline"][field]["keys"]
    assert initial_keys[0][value_field] == stale[value_field]
    assert initial_keys[0].get(position_field) is None
    assert initial_keys[1][position_field] == [2, 3, 4]

    replay(p, "undo")
    assert p.get(COMPILED).json()["timeline"][field]["keys"] == initial_keys[:1]
    restored = replay(p, "redo")
    assert restored.headers["etag"] == snapshot(p, COMPILED)[0]
    assert p.get(COMPILED).json()["timeline"][field]["keys"] == initial_keys
    replay(p, "undo")

    with independent_scene_write(p) as db:
        assert (
            db.execute(
                "DELETE FROM scene_points WHERE project_id=? AND id=?", (p.id, live_point)
            ).rowcount
            == 1
        )
    assert p.get("/scene-points").json() == []
    before = snapshot(p, COMPILED, "/scene-points")
    patch(stale, added, status=422)
    assert snapshot(p, COMPILED, "/scene-points") == before
    replay(p, "redo", 409)
    assert snapshot(p, COMPILED, "/scene-points") == before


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
