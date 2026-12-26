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


def saved_affine_world(scene, object_id):
    """Independent root-first affine product of the saved column-major transforms."""
    by_id = {row["id"]: row for row in scene.json()}
    chain = []
    while object_id is not None:
        row = by_id[object_id]
        local = row["local_matrix"]
        if local is None:
            assert row["quaternion"] == [0, 0, 0, 1]
            sx, sy, sz = row["scale"]
            local = [sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, sz, 0, *row["position"], 1]
        chain.append(local)
        object_id = row["parent_id"]
    world = chain.pop()
    for local in reversed(chain):
        world = [
            world[r] * local[c]
            + world[r + 4] * local[c + 1]
            + world[r + 8] * local[c + 2]
            + world[r + 12] * local[c + 3]
            for c in range(0, 16, 4)
            for r in range(4)
        ]
    return world


def test_group_preserves_tiny_placement_without_losing_its_offset(editor):
    project = editor.project()
    far = place_box(project, 10000)
    tiny = project.mutate(
        "POST", OBJECTS, 201, json={**BOX, "position": [5e-13, 0, 0], "scale": [1e-15] * 3}
    ).json()["id"]
    before = project.get(OBJECTS)
    grouped = project.mutate("POST", OBJECTS + "/group", 201, json={"object_ids": [tiny, far]})
    after = project.get(OBJECTS)
    original, actual = (saved_affine_world(scene, tiny) for scene in (before, after))
    print(f"Tiny pose HTTP {grouped.status_code}: {original} -> {actual}")
    assert original[12] == 5e-13 and actual == original
    assert saved_affine_world(after, far) == saved_affine_world(before, far)
    assert grouped.json()["position"] == [0, 0, 0]
    assert after.headers["etag"] == grouped.headers["etag"]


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


def test_group_uses_old_parent_pivot_in_containing_frame(editor):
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
    expected = {id_: saved_affine_world(before, id_) for id_ in (root, peer, branch, member)}
    # Regrouping the old locals first would round away the 1. The saved product
    # evaluates (1e16 + -1e16) + 1 instead, as must the proposed hierarchy.
    assert expected[member][12] == 1 and 1e16 + (-1e16 + 1) == 0
    body = {"object_ids": [member, peer]}
    editor.request("POST", project.path + path, 409, headers={"If-Match": '"0"'}, json=body)
    project.mutate("POST", path, 404, json={"object_ids": [member, foreign]})
    assert_scene_unchanged(project, before)
    assert_scene_unchanged(other, other_before)
    assert project.get().json() == project_before

    grouped = project.mutate("POST", path, 201, json=body)
    after = project.get(OBJECTS)
    group = grouped.json()
    actual = {id_: saved_affine_world(after, id_) for id_ in expected}
    print(
        f"Old-parent pivot HTTP {grouped.status_code}: pivot={group['position']}, "
        f"{expected[member]} -> {actual[member]}"
    )
    assert group["parent_id"] == root and group["position"] == [-1e16, 0, 0]
    assert group["quaternion"] == [0, 0, 0, 1] and group["scale"] == [1, 1, 1]
    assert group["local_matrix"] is None
    assert actual == expected
    by_id = {row["id"]: row for row in after.json()}
    assert by_id[peer]["parent_id"] == by_id[member]["parent_id"] == group["id"]
    assert by_id[peer]["position"] == [1e16, 0, 0] and by_id[member]["position"] == [1, 0, 0]
    assert after.headers["etag"] == grouped.headers["etag"]


@pytest.mark.parametrize(
    "local_x", [1, 9e14 + 1, 5e-13], ids=["promoted-root", "unselected-descendant", "tiny"]
)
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
    tiny = local_x == 5e-13
    transform = {"position": [local_x, 0, 0], **({"scale": [1e-15] * 3} if tiny else {})}
    project.mutate("PATCH", f"{OBJECTS}/{a}", json=transform)
    leaf = place_box(project, 0 if tiny else 1 - local_x, a)
    pin = project.mutate(
        "POST",
        "/comment-pins",
        201,
        json={"position": [0, 0, 0], "text": "Keep the group link", "scene_object_id": group},
    ).json()
    before = project.get(OBJECTS)
    project_before = project.get()
    pins_before = project.get("/comment-pins")
    other_before = other.get(OBJECTS)
    assert saved_affine_world(before, leaf)[12] == (local_x if tiny else 1)
    if local_x <= 1:
        # Adjacent possible promotion locals bracket the target but skip it.
        local = local_x - 1e16
        assert [1e16 + math.nextafter(local, math.inf), 1e16 + local] == [2, 0]

    editor.request("POST", project.path + path, 409, headers={"If-Match": '"0"'})
    other.mutate("POST", path, 404)
    assert_scene_unchanged(other, other_before)
    assert_scene_unchanged(project, before)
    refusal = project.mutate("POST", path, 422)
    assert "world transform" in refusal.json()["detail"]
    assert_scene_unchanged(project, before)
    persisted_project = project.get()
    assert persisted_project.json() == project_before.json()
    assert persisted_project.headers["etag"] == project_before.headers["etag"]
    persisted_pins = project.get("/comment-pins")
    assert persisted_pins.json() == pins_before.json() == [pin]
    assert persisted_pins.headers.get("etag") == pins_before.headers.get("etag")
    print(f"Ungroup refusal HTTP {refusal.status_code}: x={local_x}, scene/pins/revision unchanged")

    # A fresh, representable transform on the same hierarchy can still be promoted.
    project.mutate("PATCH", f"{OBJECTS}/{a}", json={"position": [2, 0, 0]})
    before = project.get(OBJECTS)
    result = project.mutate("POST", path, 204)
    after = project.get(OBJECTS)
    assert after.headers["etag"] == result.headers["etag"]
    assert saved_affine_world(after, a)[12] == 2
    assert saved_affine_world(after, leaf) == saved_affine_world(before, leaf)
    assert project.get("/comment-pins").json()[0]["scene_object_id"] is None


@pytest.mark.parametrize("scale", [1e-15, 1, 1e15])
def test_nested_group_and_ungroup_allow_roundoff_in_rotated_shear(editor, scale):
    project = editor.project()
    cosine, sine = math.cos(0.71), math.sin(0.71)
    rotated = [cosine, sine, 0, 0, -sine, cosine, 0, 0, 0, 0, 2.3, 0, 0.3, -0.8, 1.1, 1]
    root_matrix = [value * scale if i % 4 != 3 else value for i, value in enumerate(rotated)]
    shear = [1.1, 0, 0, 0, 0.37, 2.1, 0, 0, -0.11, 0.16, 1.7, 0, -2.7, 1.3, 0.7, 1]

    def place(matrix, parent=None):
        return project.mutate(
            "POST", OBJECTS, 201, json={**BOX, "local_matrix": matrix, "parent_id": parent}
        ).json()["id"]

    root = place(root_matrix)
    peer = place(rotated, root)
    branch = place(shear, root)
    member = place(rotated, branch)
    leaf = place(shear, member)

    def check_poses(before, after):
        error = 0.0
        for id_ in (peer, member, leaf):
            old, new = (saved_affine_world(scene, id_) for scene in (before, after))
            error = max(error, *(abs(a - b) / scale for a, b in zip(old, new, strict=True)))
            assert [v / scale for v in new[:15]] == pytest.approx(
                [v / scale for v in old[:15]], rel=0, abs=2e-14
            )
            assert new[15] == old[15] == 1
        return error

    before = project.get(OBJECTS)
    grouped = project.mutate("POST", OBJECTS + "/group", 201, json={"object_ids": [member, peer]})
    assert grouped.json()["parent_id"] == root
    group = grouped.json()["id"]
    group_error = check_poses(before, project.get(OBJECTS))
    # Force a different association during promotion through a changed group.
    project.mutate("PATCH", f"{OBJECTS}/{group}", json={"local_matrix": shear})
    before = project.get(OBJECTS)
    ungrouped = project.mutate("POST", f"{OBJECTS}/{group}/ungroup", 204)
    after = project.get(OBJECTS)
    ungroup_error = check_poses(before, after)
    print(f"Scale {scale:g}: normalized group/promote errors {group_error:g}/{ungroup_error:g}")
    assert max(group_error, ungroup_error) > 0
    assert after.headers["etag"] == ungrouped.headers["etag"]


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
