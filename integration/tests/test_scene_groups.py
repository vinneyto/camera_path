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
