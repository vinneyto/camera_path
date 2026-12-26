"""Exercise structural proposals through the migrated SQLite/HTTP server."""

from uuid import uuid4

import test_approved_local_agent
from test_approved_local_agent import as_key
from test_comment_scene_diff import add_model, new_diff, replace
from test_comment_threads import PINS, note, pin_thread
from test_library import upload
from test_library_bounds import glb_triangle

SCENE = "/scene-objects"
PUBLIC = "/public-comment-scene-diffs"
PRIVATE = "/comment-scene-diffs"
provision = test_approved_local_agent.provision


def cube(project, *, name, **fields):
    saved = project.mutate(
        "POST", SCENE, 201, json={"primitive": '{"type":"cube"}', **fields}
    ).json()
    return project.mutate("PATCH", SCENE + "/" + saved["id"], json={"name": name}).json()


def group(group_id, *members):
    return {"op": "group_objects", "object_id": group_id, "object_ids": members}


def ungroup(group_id):
    return {"op": "ungroup_objects", "object_id": group_id}


def assert_scene_unchanged(project, before):
    actual = project.get(SCENE)
    assert actual.content == before.content and actual.headers["etag"] == before.headers["etag"]


def test_group_preview_and_editor_apply_use_the_same_ordered_scene(editor, provision):
    project = editor.project()
    root = cube(project, name="Anisotropic", scale=[2, 1, 3])
    project.mutate("PATCH", SCENE + "/" + root["id"], json={"visible": False})
    child = cube(
        project,
        name="Rotated child",
        parent_id=root["id"],
        quaternion=[0, 0, 1, 2],
        position=[2, 3, 4],
    )
    descendant = cube(project, name="Descendant", parent_id=child["id"], position=[1, 2, 3])
    old_peer = cube(project, name="Peer", position=[-1, 0, 0])
    old_group = project.mutate(
        "POST", SCENE + "/group", 201, json={"object_ids": [old_peer["id"], root["id"]]}
    ).json()
    linked = new_diff(project, scene_object_id=child["id"])
    pin = linked.split("/")[2]
    draft_path = new_diff(project)
    before = project.get(SCENE)
    staged, new_group = str(uuid4()), str(uuid4())
    agent = provision(approved=False)
    operations = [
        ungroup(old_group["id"]),
        add_model(staged),
        group(new_group, staged, child["id"], descendant["id"]),
    ]
    draft = as_key(
        editor,
        agent,
        "PUT",
        project.path + draft_path,
        json={"revision": 0, "operations": operations},
    ).json()
    guest = editor.request("GET", project.path + PUBLIC, auth=False).json()
    private = project.get(PRIVATE).json()
    assert guest["proposals"] == private["proposals"]
    (pending,) = guest["proposals"]
    projection = pending["projection"]
    assert draft["projection"] == projection
    assert projection["scene_revision"] == int(before.headers["etag"].strip('"'))
    assert projection["removed_object_ids"] == [old_group["id"]]
    rows = {item["id"]: item for item in projection["upserts"]}
    assert rows[new_group]["group"] and rows[new_group]["library_asset_id"] is None
    assert rows[staged]["parent_id"] == rows[child["id"]]["parent_id"] == new_group
    assert rows[child["id"]]["local_matrix"] is not None and not rows[child["id"]]["visible"]
    expected = {item["id"]: item for item in before.json()}
    del expected[old_group["id"]]
    expected.update(rows)
    assert expected[descendant["id"]]["parent_id"] == child["id"]
    assert_scene_unchanged(project, before)
    # Discussion can continue without performing Apply or invalidating the exact graph.
    project.mutate("POST", pin_thread(draft_path.split("/")[2]), 201, json=note("Still in review"))
    after_reply = project.get(SCENE)
    assert (
        after_reply.content == before.content
        and after_reply.headers["etag"] != before.headers["etag"]
    )
    revision = int(after_reply.headers["etag"].strip('"'))
    assert project.get(draft_path).json()["projection"] == {
        **projection,
        "scene_revision": revision,
    }

    apply = project.path + draft_path + "/apply"
    reviewed = after_reply.headers["etag"]
    for key in ({}, agent, provision(approved=True)):
        as_key(editor, key, "POST", apply, 401, etag=reviewed, json={"revision": 1})
    assert_scene_unchanged(project, after_reply)
    receipt = editor.request("POST", apply, headers={"If-Match": reviewed}, json={"revision": 1})
    assert receipt.json()["applied_scene_revision"] == revision + 1
    assert project.get(SCENE).json() == sorted(expected.values(), key=lambda row: row["sort_order"])
    assert (
        next(row for row in project.get(PINS).json() if row["id"] == pin)["scene_object_id"]
        == child["id"]
    )
    assert editor.request("GET", project.path + PUBLIC, auth=False).json()["proposals"] == []
    editor.stop()
    editor.start()
    assert project.get(SCENE).json() == sorted(expected.values(), key=lambda row: row["sort_order"])
    assert project.get(draft_path).json()["receipt"] == receipt.json()


def test_invalid_order_cross_project_and_stale_group_draft_are_atomic(editor):
    project = editor.project()
    first = cube(project, name="One")
    peer = cube(project, name="Two")
    foreign = cube(editor.project(), name="Foreign")
    draft_path = new_diff(project)
    pin_path = project.path + draft_path
    group_id, new_id = str(uuid4()), str(uuid4())
    before = project.get(SCENE)
    for malformed in (
        group("A1234567-0000-4000-8000-0123456789ab", first["id"], peer["id"]),
        group(group_id, first["id"], first["id"]),
        {**group(group_id, first["id"], peer["id"]), "upserts": []},
    ):
        editor.request("PUT", pin_path, 422, json={"revision": 0, "operations": [malformed]})
    for operations in (
        [group(group_id, first["id"], new_id), add_model(new_id)],
        [add_model(new_id), group(group_id, first["id"], foreign["id"])],
        [add_model(new_id), ungroup(peer["id"])],
    ):
        editor.request("PUT", pin_path, 409, json={"revision": 0, "operations": operations})
        assert_scene_unchanged(project, before)
        assert project.get(draft_path).json()["state"] == "none"
    old = replace(editor, project, draft_path, group(group_id, first["id"], peer["id"])).json()
    assert old["projection"] is not None
    editor.request(
        "PUT",
        pin_path,
        409,
        json={"revision": 1, "operations": [add_model(new_id), ungroup(peer["id"])]},
    )
    assert project.get(draft_path).json() == old
    assert_scene_unchanged(project, before)
    project.mutate("PATCH", SCENE + "/" + first["id"], json={"position": [1, 0, 0]})
    moved = project.get(SCENE)
    assert project.get(draft_path).json()["projection"] is None
    editor.request(
        "POST",
        pin_path + "/apply",
        409,
        headers={"If-Match": before.headers["etag"]},
        json={"revision": 1},
    )
    project.mutate("POST", draft_path + "/apply", 409, json={"revision": 1})
    assert_scene_unchanged(project, moved)
    refreshed = replace(
        editor, project, draft_path, group(group_id, first["id"], peer["id"]), revision=1
    ).json()
    assert refreshed["projection"] is not None and refreshed["revision"] == 2


def test_ungroup_after_an_earlier_write_rolls_back_if_group_gets_a_link(editor):
    project = editor.project()
    a = cube(project, name="One")
    b = cube(project, name="Two")
    saved_group = project.mutate(
        "POST", SCENE + "/group", 201, json={"object_ids": [a["id"], b["id"]]}
    ).json()
    draft_path = new_diff(project)
    transient = str(uuid4())
    draft = replace(
        editor, project, draft_path, add_model(transient), ungroup(saved_group["id"])
    ).json()
    assert draft["projection"]["removed_object_ids"] == [saved_group["id"]]
    linked = new_diff(project, scene_object_id=saved_group["id"])
    before = project.get(SCENE)
    watched = project.get(draft_path).json()
    assert watched == {**draft, "projection": None}
    guest = editor.request("GET", project.path + PUBLIC, auth=False).json()
    assert guest["protected_object_ids"] == [saved_group["id"]]
    assert guest["proposals"][0]["projection"] is None
    rejected = project.mutate("POST", draft_path + "/apply", 409, json={"revision": 1})
    assert "Operation 2:" in rejected.json()["detail"]
    assert_scene_unchanged(project, before)
    assert project.get(draft_path).json() == watched
    assert (
        next(row for row in project.get(PINS).json() if row["id"] == linked.split("/")[2])[
            "scene_object_id"
        ]
        == saved_group["id"]
    )


def test_nested_proposal_group_can_be_selected_and_ungrouped_in_same_draft(editor):
    project = editor.project()
    a, b, parent, temporary, permanent = (str(uuid4()) for _ in range(5))
    one = add_model(a)
    one["data"]["parent_id"] = parent
    path = new_diff(project)
    draft = replace(
        editor,
        project,
        path,
        add_model(parent),
        one,
        add_model(b),
        group(temporary, a, b),
        group(permanent, temporary, parent),
        ungroup(temporary),
    ).json()
    assert project.get(SCENE).json() == []
    assert draft["projection"]["removed_object_ids"] == []
    expected = draft["projection"]["upserts"]
    assert {row["id"] for row in expected} == {a, b, parent, permanent}
    assert all(row["parent_id"] == permanent for row in expected if row["id"] != permanent)
    project.mutate("POST", path + "/apply", json={"revision": 1})
    assert project.get(SCENE).json() == expected


def test_structural_public_file_is_exact_and_retires_with_dependency_fence(editor):
    project = editor.project()
    other = editor.project()
    peer = cube(project, name="Existing")
    data = glb_triangle()
    asset = upload(editor, data, "glb")
    orphan = upload(editor, data, "glb")
    catalog = editor.request("GET", "/api/v1/library", auth=False).json()
    draft_path = new_diff(project)
    staged, group_id = str(uuid4()), str(uuid4())
    file = {"asset_id": asset["id"], "file_id": asset["primary_file_id"]}
    operation = {
        "op": "create_model",
        "object_id": staged,
        "data": {"name": "Scoped asset", "asset": file},
    }
    published = replace(editor, project, draft_path, operation, group(group_id, staged, peer["id"]))
    assert published.json()["projection"]["required_files"] == [{**file, "format": "glb"}]
    guest = editor.request("GET", project.path + PUBLIC, auth=False).json()
    (preview,) = guest["preview_assets"]
    assert (preview["asset_id"], preview["file_id"]) == (file["asset_id"], file["file_id"])
    url = preview["download_url"]
    assert editor.request("GET", url, auth=False).content == data
    editor.request("GET", url.replace(project.id, other.id), 404, auth=False)
    editor.request("GET", url.replace(asset["id"], orphan["id"]), 404, auth=False)
    editor.request("GET", project.path + draft_path, 401, auth=False)
    assert editor.request("GET", "/api/v1/library", auth=False).json() == catalog
    project.mutate("PATCH", SCENE + "/" + peer["id"], json={"visible": False})
    before = project.get(SCENE)
    editor.request("GET", url, 404, auth=False)
    stale = editor.request("GET", project.path + PUBLIC, auth=False).json()
    assert stale["preview_assets"] == [] and stale["proposals"][0]["projection"] is None
    project.mutate("POST", draft_path + "/apply", 409, json={"revision": 1})
    assert_scene_unchanged(project, before)
