"""Saved scene grouping through Uvicorn, SQLite, and the public API contract."""

import math

import pytest
from test_api_keys import issue
from test_library import gaussian_ply, upload
from test_library_bounds import glb_triangle
from test_scene_skybox import _png

OBJECTS = "/scene-objects"
BOX = {"primitive": '{"type":"cube"}'}
EXACT = [1, 0, 0, 0, 0.25, 2, 0, 0, 0, 0, -1, 0, 7, 8, 9, 1]


def test_group_nested_mixed_models_survives_restart_and_promotes_direct_children(editor):
    p = editor.project()
    other = editor.project()
    ply_bytes = gaussian_ply((0, 1, 2), (3, 5, 6))
    glb_bytes = glb_triangle()
    ply, glb = upload(editor, ply_bytes), upload(editor, glb_bytes, "glb")
    sky = upload(editor, _png(), "png")

    def place(**data):
        return p.mutate("POST", OBJECTS, 201, json=data).json()

    container = place(**BOX, position=[100, 8, 3], scale=[3, 2, 1])["id"]
    a = place(**BOX, parent_id=container, position=[2, 0, 0])["id"]
    b = place(**BOX, parent_id=container, position=[5, 0, 0])["id"]
    p.mutate("PATCH", f"{OBJECTS}/{a}", json={"visible": False})
    gaussian = place(library_asset_id=ply["id"], parent_id=a, position=[1, 3, 4])
    mesh = place(library_asset_id=glb["id"], parent_id=b, local_matrix=EXACT)
    leaf = place(**BOX, parent_id=mesh["id"])
    ambient = place(light={"type": "ambient", "color": "#ffffff", "intensity": 1})
    directional = place(
        light={
            "type": "directional",
            "color": "#ffffff",
            "intensity": 1,
            "direction": [1, 2, 3],
            "cast_shadow": False,
        }
    )
    skybox = place(library_asset_id=sky["id"], skybox=True)
    foreign = other.mutate("POST", OBJECTS, 201, json=BOX).json()
    ids = [mesh["id"], gaussian["id"], leaf["id"]]
    before = p.get(OBJECTS)
    bbox = p.get().json()["bbox"]
    assert bbox is not None
    etag = before.headers["etag"]
    body = {"object_ids": ids, "name": " Mixed "}
    for selection, status in (
        ([mesh["id"]], 422),
        ([mesh["id"], mesh["id"]], 422),
        ([mesh["id"], ambient["id"]], 422),
        ([mesh["id"], directional["id"]], 422),
        ([mesh["id"], skybox["id"]], 422),
        ([mesh["id"], foreign["id"]], 404),
        ([mesh["id"], "missing"], 404),
    ):
        p.mutate("POST", OBJECTS + "/group", status, json={"object_ids": selection})
    editor.request(
        "POST", p.path + OBJECTS + "/group", 401, auth=False, headers={"If-Match": etag}, json=body
    )
    editor.request("POST", p.path + OBJECTS + "/group", 428, json=body)
    editor.request("POST", p.path + OBJECTS + "/group", 409, headers={"If-Match": '"0"'}, json=body)
    assert p.get(OBJECTS).json() == before.json() and p.get().headers["etag"] == etag

    _, agent = issue(editor, "agent")
    _, destructive = issue(editor, "agent", allow_destructive=True)
    _, worker = issue(editor, "worker")
    editor.request(
        "POST",
        p.path + OBJECTS + "/group",
        401,
        auth=False,
        headers={**worker, "If-Match": etag},
        json=body,
    )
    result = editor.request(
        "POST",
        p.path + OBJECTS + "/group",
        201,
        auth=False,
        headers={**agent, "If-Match": etag},
        json=body,
    )
    group = result.json()
    group_path = f"{OBJECTS}/{group['id']}"
    assert group["group"] and group["name"] == "Mixed"
    assert group["parent_id"] == container and group["position"] == [3, 3, 4]
    assert group["local_matrix"] is None
    assert int(result.headers["etag"].strip('"')) == int(etag.strip('"')) + 1
    saved = p.get(OBJECTS)
    assert saved.headers["etag"] == result.headers["etag"]
    rows = {row["id"]: row for row in saved.json()}
    assert p.get().json()["bbox"] == bbox
    assert rows[leaf["id"]] == leaf
    assert rows[gaussian["id"]]["visible"] is False
    assert rows[gaussian["id"]]["parent_id"] == rows[mesh["id"]]["parent_id"] == group["id"]
    expected_mesh = EXACT[:12] + [9, 5, 5, 1]
    assert rows[mesh["id"]]["local_matrix"] == expected_mesh
    for original, content in ((gaussian, ply_bytes), (mesh, glb_bytes)):
        stored = rows[original["id"]]
        for field in ("library_asset_id", "library_asset_file_id", "format", "download_url"):
            assert stored[field] == original[field]
        assert editor.request("GET", stored["download_url"], auth=False).content == content
    library = editor.request("GET", "/api/v1/library").json()
    assert {asset["id"] for asset in library} == {ply["id"], glb["id"], sky["id"]}
    assert rows[ambient["id"]] == ambient and rows[skybox["id"]] == skybox

    editor.stop()
    editor.start()
    assert editor.request("GET", p.path + OBJECTS, auth=False).json() == saved.json()
    other.mutate("POST", group_path + "/ungroup", 404)
    p.mutate("POST", f"{OBJECTS}/{mesh['id']}/ungroup", 422)
    p.mutate("DELETE", group_path, 409)
    p.mutate("PATCH", group_path, 422, json={"parent_id": leaf["id"]})
    assert p.get(OBJECTS).json() == saved.json()

    point = place(
        light={"type": "point", "color": "#ffffff", "intensity": 2, "cast_shadow": False},
        parent_id=group["id"],
        position=[1, 2, 3],
    )
    # Exercise exact transform editing, then promotion through a changed (shearing) group.
    edited = p.mutate("PATCH", group_path, json={"local_matrix": EXACT, "visible": False}).json()
    assert edited["local_matrix"] == EXACT and edited["position"] == [7, 8, 9]
    p.mutate("PATCH", group_path, 422, json={"position": [5, 5, 5]})
    p.mutate("PATCH", group_path, 422, json={"local_matrix": None})
    assert next(row for row in p.get(OBJECTS).json() if row["id"] == group["id"]) == edited
    pin = p.mutate(
        "POST",
        "/comment-pins",
        201,
        json={
            "position": [1, 2, 3],
            "text": "Attached to group only",
            "scene_object_id": group["id"],
        },
    ).json()
    member_pin = p.mutate(
        "POST",
        "/comment-pins",
        201,
        json={
            "position": [1, 2, 3],
            "text": "Attached to member",
            "scene_object_id": mesh["id"],
        },
    ).json()
    live = p.get().headers["etag"]
    target = p.path + group_path + "/ungroup"
    editor.request("POST", target, 403, auth=False, headers={**agent, "If-Match": live})
    editor.request("POST", target, 401, auth=False, headers={"If-Match": live})
    editor.request("POST", target, 428)
    editor.request("POST", target, 409, headers={"If-Match": result.headers["etag"]})
    assert p.get().headers["etag"] == live
    ungrouped = editor.request(
        "POST", target, 204, auth=False, headers={**destructive, "If-Match": live}
    )
    assert not ungrouped.content
    assert int(ungrouped.headers["etag"].strip('"')) == int(live.strip('"')) + 1
    after = {row["id"]: row for row in p.get(OBJECTS).json()}
    assert set(after) == set(rows) - {group["id"]} | {point["id"]}
    for object_id in (mesh["id"], gaussian["id"], point["id"]):
        assert after[object_id]["parent_id"] == container and not after[object_id]["visible"]
    assert after[point["id"]]["position"] == [8.5, 12, 6]
    assert after[mesh["id"]]["local_matrix"] == [
        1,
        0,
        0,
        0,
        0.75,
        4,
        0,
        0,
        0,
        0,
        1,
        0,
        17.25,
        18,
        4,
        1,
    ]
    assert after[leaf["id"]] == leaf
    pins = {row["id"]: row for row in p.get("/comment-pins").json()}
    assert pins[pin["id"]]["scene_object_id"] is None
    assert pins[member_pin["id"]]["scene_object_id"] == mesh["id"]
    assert pins[pin["id"]]["text"] == "Attached to group only"


def test_exact_scene_matrix_validity_and_direct_parent_patches_keep_local(editor):
    p = editor.project()
    a = p.mutate("POST", OBJECTS, 201, json=BOX).json()
    exact = EXACT.copy()
    exact[2] = -0.0
    b = p.mutate("POST", OBJECTS, 201, json={**BOX, "local_matrix": exact}).json()
    path = f"{OBJECTS}/{b['id']}"
    assert b["local_matrix"] == exact and not b["group"]
    assert math.copysign(1, b["local_matrix"][2]) == -1
    before = p.get(OBJECTS)
    singular = EXACT.copy()
    singular[8:12] = EXACT[:4]
    perspective = EXACT.copy()
    perspective[3] = 0.5
    nonfinite = EXACT.copy()
    nonfinite[0] = "Infinity"
    for invalid in (singular, perspective, nonfinite, EXACT[:-1]):
        p.mutate("PATCH", path, 422, json={"local_matrix": invalid})
    p.mutate("PATCH", path, 422, json={"local_matrix": EXACT, "scale": [1, 1, 1]})
    p.mutate("POST", OBJECTS, 422, json={**BOX, "local_matrix": singular})
    p.mutate("POST", OBJECTS, 422, json={"group": True})
    assert (p.get(OBJECTS).headers["etag"], p.get(OBJECTS).json()) == (
        before.headers["etag"],
        before.json(),
    )
    nested = p.mutate("PATCH", path, json={"parent_id": a["id"], "name": "Affine member"}).json()
    assert nested["parent_id"] == a["id"] and nested["local_matrix"] == exact
    detached = p.mutate("PATCH", path, json={"parent_id": None}).json()
    assert detached["parent_id"] is None and detached["local_matrix"] == pytest.approx(exact)
    assert math.copysign(1, detached["local_matrix"][2]) == -1
    p.mutate("PATCH", path, json={"local_matrix": EXACT})
    reloaded = next(row for row in p.get(OBJECTS).json() if row["id"] == b["id"])
    assert math.copysign(1, reloaded["local_matrix"][2]) == 1


def world_x(scene, object_id):
    """Independent root-to-leaf binary64 composition for translation-only fixtures."""
    by_id = {row["id"]: row for row in scene.json()}
    positions = []
    while object_id is not None:
        row = by_id[object_id]
        if row["local_matrix"] is not None:
            assert row["local_matrix"][:12] == [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]
            positions.append(row["local_matrix"][12])
        else:
            assert row["scale"] == [1, 1, 1] and row["quaternion"] == [0, 0, 0, 1]
            positions.append(row["position"][0])
        object_id = row["parent_id"]
    result = 0.0
    for x in reversed(positions):
        result += x
    return result


def place_box(project, x, parent=None):
    return project.mutate(
        "POST", OBJECTS, 201, json={**BOX, "position": [x, 0, 0], "parent_id": parent}
    ).json()["id"]


def assert_scene_unchanged(project, before):
    after = project.get(OBJECTS)
    assert after.headers["etag"] == before.headers["etag"]
    assert after.json() == before.json()


def test_group_preserves_representable_cancelled_origin(editor):
    project = editor.project()
    root = place_box(project, 1e16)
    parent = place_box(project, -1e16, root)
    member = place_box(project, 1, parent)
    peer = place_box(project, 8)
    before = project.get(OBJECTS)
    assert world_x(before, member) == 1
    grouped = project.mutate("POST", OBJECTS + "/group", 201, json={"object_ids": [member, peer]})
    saved = project.get(OBJECTS)
    assert saved.headers["etag"] == grouped.headers["etag"]
    assert (
        next(row for row in saved.json() if row["id"] == member)["parent_id"]
        == grouped.json()["id"]
    )
    assert world_x(saved, member) == 1 and world_x(saved, peer) == 8


def test_group_checks_unselected_descendant_and_uses_lossless_pivot(editor):
    project = editor.project()
    pivot = place_box(project, 1e16)
    member = place_box(project, 9e14 + 1)
    leaf = place_box(project, -9e14, member)
    before = project.get(OBJECTS)
    assert world_x(before, leaf) == 1
    grouped = project.mutate("POST", OBJECTS + "/group", 201, json={"object_ids": [member, pivot]})
    saved = project.get(OBJECTS)
    assert grouped.json()["position"] == [0, 0, 0]
    assert world_x(saved, leaf) == 1 and world_x(saved, member) == 9e14 + 1
    assert next(row for row in saved.json() if row["id"] == leaf) == next(
        row for row in before.json() if row["id"] == leaf
    )


def test_group_rejects_pose_loss_in_containing_frame_without_writes(editor):
    project = editor.project()
    other = editor.project()
    root = place_box(project, 1e16)
    peer = place_box(project, 0, root)
    branch = place_box(project, -1e16, root)
    member = place_box(project, 1, branch)
    foreign = place_box(other, 0)
    path = OBJECTS + "/group"
    before = project.get(OBJECTS)
    other_before = other.get(OBJECTS)
    project_before = project.get().json()
    assert world_x(before, member) == 1
    body = {"object_ids": [member, peer]}
    editor.request("POST", project.path + path, 409, headers={"If-Match": '"0"'}, json=body)
    project.mutate("POST", path, 404, json={"object_ids": [member, foreign]})
    refused = project.mutate("POST", path, 422, json=body)
    assert "world transform" in refused.json()["detail"]
    assert_scene_unchanged(project, before)
    assert_scene_unchanged(other, other_before)
    assert project.get().json() == project_before


@pytest.mark.parametrize("local_x", [1, 9e14 + 1], ids=["promoted-root", "unselected-descendant"])
def test_ungroup_rejects_unrepresentable_world_pose_atomically(editor, local_x):
    project = editor.project()
    other = editor.project()
    root = place_box(project, 1e16)
    a, b = place_box(project, 0, root), place_box(project, 0, root)
    group = project.mutate("POST", OBJECTS + "/group", 201, json={"object_ids": [a, b]}).json()[
        "id"
    ]
    path = f"{OBJECTS}/{group}/ungroup"
    project.mutate("PATCH", f"{OBJECTS}/{group}", json={"position": [-1e16, 0, 0]})
    project.mutate("PATCH", f"{OBJECTS}/{a}", json={"position": [local_x, 0, 0]})
    leaf = place_box(project, 1 - local_x, a)
    pin = project.mutate(
        "POST",
        "/comment-pins",
        201,
        json={"position": [0, 0, 0], "text": "Keep the group link", "scene_object_id": group},
    ).json()
    before = project.get(OBJECTS)
    other_before = other.get(OBJECTS)
    assert world_x(before, leaf) == 1

    editor.request("POST", project.path + path, 409, headers={"If-Match": '"0"'})
    other.mutate("POST", path, 404)
    assert_scene_unchanged(other, other_before)
    assert_scene_unchanged(project, before)
    project.mutate("POST", path, 422)
    assert_scene_unchanged(project, before)
    assert project.get("/comment-pins").json() == [pin]

    # A fresh, representable transform on the same hierarchy can still be promoted.
    project.mutate("PATCH", f"{OBJECTS}/{a}", json={"position": [2, 0, 0]})
    before = project.get(OBJECTS)
    result = project.mutate("POST", path, 204)
    after = project.get(OBJECTS)
    assert after.headers["etag"] == result.headers["etag"]
    assert world_x(after, a) == 2 and world_x(after, leaf) == world_x(before, leaf)
    assert project.get("/comment-pins").json()[0]["scene_object_id"] is None


@pytest.mark.parametrize("method", ["POST", "PATCH"])
@pytest.mark.parametrize(
    "last", [10.0, math.nextafter(10.0, math.inf)], ids=["singular", "unstable"]
)
def test_exact_scene_matrix_rejects_unusable_linear_part_without_writes(editor, method, last):
    project = editor.project()
    placed = place_box(project, 4)
    path = OBJECTS if method == "POST" else f"{OBJECTS}/{placed}"
    # The third row is the sum of the first two, or one ULP away from it.
    # Floating-point elimination can give a finite inverse in both cases.
    matrix = [-8, -1, -9, 0, 5, -1, 4, 0, 3, 7, last, 0, 0, 0, 0, 1]
    payload = {"local_matrix": matrix, **(BOX if method == "POST" else {})}
    before = project.get(OBJECTS)
    project.mutate(method, path, 422, json=payload)
    assert_scene_unchanged(project, before)


def test_scene_matrix_patch_allows_omission_but_rejects_explicit_null(editor):
    project = editor.project()
    # Highly nonuniform axes and shear are not, on their own, singular.
    exact = [1e-12, 0, 0, 0, 2e10, 3e10, 0, 0, 0, 0, 2, 0, 1, 2, 3, 1]
    placed = project.mutate("POST", OBJECTS, 201, json={**BOX, "local_matrix": exact}).json()
    path = f"{OBJECTS}/{placed['id']}"
    before = project.get(OBJECTS)
    project.mutate("PATCH", path, 422, json={"local_matrix": None, "name": "Do not save"})
    assert_scene_unchanged(project, before)
    result = project.mutate("PATCH", path, json={"name": "Keep the matrix"})
    saved = project.get(OBJECTS)
    assert saved.headers["etag"] == result.headers["etag"]
    assert saved.json() == [result.json()]
    assert saved.json()[0]["name"] == "Keep the matrix"
    assert saved.json()[0]["local_matrix"] == exact
