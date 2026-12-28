"""Exercise the complete GLB proposal and managed Library paths over loopback HTTP."""

import json
import sqlite3
import struct
from contextlib import closing
from hashlib import sha256
from uuid import uuid4

import pytest
from test_comment_scene_diff import add_model, new_diff, reference, replace
from test_comment_scene_groups import PRIVATE, PUBLIC, SCENE, assert_scene_unchanged, cube, group
from test_comment_threads import PINS
from test_library import upload
from test_library_bounds import glb_triangle

LIBRARY = "/api/v1/library"
MATRIX = [2, 0, 0, 0, 0.25, 3, 0, 0, 0, 0, 1, 0, 8, 9, 10, 1]
ROOTS = ([3, 4, 5], [-8, 7, 2])


def unpack_glb(raw):
    size = int.from_bytes(raw[12:16], "little")
    return json.loads(raw[20 : 20 + size]), raw[20 + size :]


def two_branches(*, nested=False):
    document, binary = unpack_glb(glb_triangle())
    document["scenes"][0]["nodes"].append(2)
    document["nodes"].append({"mesh": 0, "translation": ROOTS[1]})
    if nested:
        document["nodes"][0]["children"].append(3)
        document["nodes"].append({"mesh": 0, "translation": [1, 2, 3]})
    content = json.dumps(document).encode()
    content += b" " * (-len(content) % 4)
    return (
        struct.pack("<4sIII4s", b"glTF", 2, 20 + len(content) + len(binary), len(content), b"JSON")
        + content
        + binary
    )


def place(project, source, **fields):
    return project.mutate(
        "POST", SCENE, 201, json={"library_asset_id": source["id"], **fields}
    ).json()


def command(object_id, **fields):
    return {"op": "decompose_glb", "object_id": object_id, **fields}


def manifest(editor, asset_id):
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db:
        row = db.execute(
            "SELECT glb_decomposition FROM library_assets WHERE id=?", (asset_id,)
        ).fetchone()
    return json.loads(row[0])


def without_download(row):
    return {**row, "download_url": None}


def test_exact_decomposition_files_and_placement_survive_review_and_apply(editor):
    project = editor.project()
    other = editor.project()
    content = two_branches()
    source = upload(editor, content, "glb")
    parent = cube(project, name="Nested frame", quaternion=[0, 0.5, 0, 1], scale=[3, 2, 1])
    saved = place(project, source, parent_id=parent["id"], local_matrix=MATRIX)
    child = cube(project, name="Original child", parent_id=saved["id"], position=[7, 8, 9])
    linked = new_diff(project, scene_object_id=saved["id"])
    path = new_diff(project)
    before = project.get(SCENE)
    draft = replace(editor, project, path, command(saved["id"])).json()
    assert_scene_unchanged(project, before)
    guest = editor.request("GET", project.path + PUBLIC, auth=False).json()
    assert guest["proposals"] == project.get("/comment-scene-diffs").json()["proposals"]
    assert draft["projection"] == guest["proposals"][0]["projection"]
    output = {row["id"]: row for row in draft["projection"]["upserts"]}
    group = output.pop(saved["id"])
    assert group == {
        **without_download(saved),
        "group": True,
        "format": None,
        "library_asset_id": None,
        "library_asset_file_id": None,
    }
    assert child["id"] not in output
    assert len(output) == len(guest["preview_assets"]) == 2
    (derived_id,) = {row["library_asset_id"] for row in output.values()}
    assert derived_id != source["id"]
    library = editor.request("GET", LIBRARY + "/" + derived_id).json()
    derived_manifest = manifest(editor, derived_id)
    assert derived_manifest["source"] == {
        "asset_id": source["id"],
        "file_id": source["primary_file_id"],
    }
    assert derived_manifest["source_sha256"] == sha256(content).hexdigest()
    assert [part["source_node_indices"] for part in derived_manifest["parts"]] == [[0, 1], [2]]
    by_file = {row["library_asset_file_id"]: row for row in output.values()}
    guest_files = {file["file_id"]: file for file in guest["preview_assets"]}
    for index, (part, file) in enumerate(
        zip(derived_manifest["parts"], library["files"], strict=True)
    ):
        assert part["file_id"] == file["id"] and part["sha256"] == file["sha256"]
        child = by_file[file["id"]]
        assert child["parent_id"] == saved["id"]
        assert child["local_matrix"] == part["matrix"]
        assert child["local_matrix"][12:15] == list(ROOTS[index])
        url = guest_files[file["id"]]["download_url"]
        exact = editor.request("GET", url, auth=False).content
        assert exact == editor.request("GET", file["download_url"]).content
        assert len(exact) == part["size_bytes"] and sha256(exact).hexdigest() == part["sha256"]
        part_document, binary = unpack_glb(exact)
        assert binary == unpack_glb(content)[1]
        assert "translation" not in part_document["nodes"][0]
        assert part_document["scenes"][0]["nodes"] == [0]
        editor.request("GET", url.replace(project.id, other.id), 404, auth=False)
    # A canonical source's private review dependency must not add another scoped file.
    preview_scope = guest["preview_assets"][0]["download_url"].rsplit("/files/", 1)[0]
    source_scope = f"{preview_scope}/files/{source['id']}/{source['primary_file_id']}"
    editor.request("GET", source_scope, 404, auth=False)
    assert editor.request("GET", source["download_url"], auth=False).content == content

    same = replace(editor, project, path, command(saved["id"]), revision=1).json()
    assert same["projection"] == draft["projection"] and same["revision"] == 2
    assert {asset["id"] for asset in editor.request("GET", LIBRARY, auth=False).json()} == {
        source["id"],
        derived_id,
    }
    for file in guest["preview_assets"]:
        editor.request("GET", file["download_url"], 404, auth=False)
    editor.stop()
    editor.start()
    assert project.get(path).json() == same
    reviewed = before.headers["etag"]
    editor.request(
        "POST",
        project.path + path + "/apply",
        401,
        auth=False,
        headers={"If-Match": reviewed},
        json={"revision": 2},
    )
    receipt = project.mutate("POST", path + "/apply", json={"revision": 2}).json()
    assert receipt["applied_scene_revision"] == int(reviewed.strip('"')) + 1
    expected = {row["id"]: without_download(row) for row in before.json()}
    expected.update({row["id"]: row for row in same["projection"]["upserts"]})
    final = sorted(expected.values(), key=lambda row: row["sort_order"])
    assert [without_download(row) for row in project.get(SCENE).json()] == final
    assert (
        next(row for row in project.get(PINS).json() if row["id"] == linked.split("/")[2])[
            "scene_object_id"
        ]
        == saved["id"]
    )
    editor.stop()
    editor.start()
    assert [without_download(row) for row in project.get(SCENE).json()] == final
    assert manifest(editor, derived_id) == derived_manifest
    assert editor.request("GET", source["download_url"], auth=False).content == content


def test_decomposition_rejects_bad_sources_and_late_operations_without_publishing(editor):
    project = editor.project()
    one_branch = place(project, upload(editor, glb_triangle(), "glb"))
    source = upload(editor, two_branches(), "glb")
    split = place(project, source)
    foreign = place(editor.project(), source)
    path = new_diff(project)
    catalog = editor.request("GET", LIBRARY, auth=False).json()
    before = project.get(SCENE)
    disk = editor.directory / "library"

    def owned_files():
        return {key.relative_to(disk) for key in disk.rglob("*") if key.is_file()}

    prior_files = owned_files()
    for ops, detail in (
        ([command(one_branch["id"])], "no_split"),
        ([command(foreign["id"])], "effective scene"),
        ([command(split["id"], wrapper_node_index=50)], "invalid_selection"),
        ([command(split["id"]), {"op": "delete_model", "object_id": str(uuid4())}], "Operation 2:"),
    ):
        response = editor.request(
            "PUT", project.path + path, 409, json={"revision": 0, "operations": ops}
        )
        assert detail in response.json()["detail"]
        assert_scene_unchanged(project, before)
        assert project.get(path).json()["state"] == "none"
        assert editor.request("GET", LIBRARY, auth=False).json() == catalog
        assert owned_files() == prior_files

    published = replace(editor, project, path, command(split["id"])).json()
    (derived_id,) = {f["asset_id"] for f in published["projection"]["required_files"]}
    listed = editor.request("GET", project.path + PUBLIC, auth=False).json()
    preview_url = listed["preview_assets"][0]["download_url"]
    editor.request("GET", preview_url, auth=False)
    editor.request("DELETE", LIBRARY + "/" + derived_id, 204)
    assert_scene_unchanged(project, before)
    editor.request("GET", preview_url, 404, auth=False)
    project.mutate("POST", path + "/apply", 409, json={"revision": 1})
    assert project.get(path).json() == {**published, "projection": None}
    assert_scene_unchanged(project, before)
    assert editor.request("GET", LIBRARY, auth=False).json() == catalog
    assert owned_files() == prior_files


def test_glb_decomposition_uses_earlier_staged_placement(editor):
    project = editor.project()
    source = upload(editor, two_branches(), "glb")
    path = new_diff(project)
    staged = str(uuid4())
    create = add_model(staged)
    create["data"] = {
        "name": "Proposal-only source",
        "asset": {
            "asset_id": source["id"],
            "file_id": source["primary_file_id"],
        },
    }
    proposal = replace(editor, project, path, create, command(staged)).json()
    assert project.get(SCENE).json() == []
    suggested = proposal["projection"]["upserts"]
    assert suggested[0]["group"] and suggested[0]["id"] == staged
    assert all(row["parent_id"] == staged for row in suggested[1:])
    project.mutate("POST", path + "/apply", json={"revision": 1})
    assert [without_download(row) for row in project.get(SCENE).json()] == suggested


def test_recreated_glb_source_does_not_revive_review(editor):
    generator = editor.project()
    root = place(generator, upload(editor, two_branches(nested=True), "glb"))
    generator_path = new_diff(generator)
    generate = command(root["id"])
    original = replace(editor, generator, generator_path, generate).json()
    (source_id,) = {f["asset_id"] for f in original["projection"]["required_files"]}
    source_url = f"{LIBRARY}/{source_id}"
    source = editor.request("GET", source_url).json()
    ref = reference(source)

    def object_key():
        with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db:
            return db.execute(
                "SELECT object_key FROM library_asset_files WHERE asset_id=? AND id=?",
                (ref["asset_id"], ref["file_id"]),
            ).fetchone()[0]

    original_key = object_key()
    original_bytes = editor.request("GET", source["download_url"], auth=False).content
    project = editor.project()
    path = new_diff(project)
    pin_id = path.split("/")[2]
    staged = str(uuid4())
    create = add_model(staged)
    create["data"] = {"name": "Derived source", "asset": ref}
    operations = (create, command(staged, wrapper_node_index=0))
    before = project.get(SCENE)
    generator_scene = generator.get(SCENE)
    draft = replace(editor, project, path, *operations).json()

    def guest():
        return editor.request("GET", project.path + PUBLIC, auth=False).json()

    preview = guest()
    assert project.get(path).json() == draft
    assert (
        project.get(PRIVATE).json()["proposals"]
        == preview["proposals"]
        == [{"pin_id": pin_id, "pin_ids": [pin_id], **draft}]
    )
    files = preview["preview_assets"]
    assert len(files) == 3  # Staged source and both derived outputs are dependencies.
    old_url = next(f["download_url"] for f in files if f["asset_id"] != source_id)
    original_part = editor.request("GET", old_url, auth=False).content
    assert original_part.startswith(b"glTF")
    editor.request("GET", old_url.replace(project.id, generator.id), 404, auth=False)

    editor.request("DELETE", source_url, 204)
    editor.request("GET", source_url, 404, auth=False)
    assert project.get(path).json() == {**draft, "projection": None}
    editor.request("GET", old_url, 404, auth=False)
    regenerated = replace(editor, generator, generator_path, generate, revision=1).json()
    assert regenerated["projection"] == original["projection"]
    source = editor.request("GET", source_url).json()
    assert reference(source) == ref and object_key() != original_key
    assert editor.request("GET", source["download_url"], auth=False).content == original_bytes

    scoped = project.get(path).json()
    private = project.get(PRIVATE).json()
    public = guest()
    stream = editor.client.get(old_url)  # Test the original exact URL, independent of discovery.
    rejected = editor.request(
        "POST",
        project.path + path + "/apply",
        409,
        headers={"If-Match": before.headers["etag"]},
        json={"revision": draft["revision"]},
    )
    assert_scene_unchanged(project, before)
    assert_scene_unchanged(generator, generator_scene)
    assert project.get(path).json() == scoped
    assert (
        scoped["projection"] is None,
        private["proposals"][0]["projection"] is None,
        public["proposals"][0]["projection"] is None,
        public["preview_assets"] == [],
        stream.status_code,
    ) == (True, True, True, True, 404)
    assert scoped == {**draft, "projection": None}
    assert (
        private["proposals"]
        == public["proposals"]
        == [{"pin_id": pin_id, "pin_ids": [pin_id], **scoped}]
    )
    assert rejected.json()["detail"] == "The structural proposal no longer matches the scene"

    reviewed = replace(editor, project, path, *operations, revision=draft["revision"]).json()
    assert reviewed["projection"] == draft["projection"]
    editor.request("GET", old_url, 404, auth=False)
    new_url = next(
        f["download_url"] for f in guest()["preview_assets"] if f["asset_id"] != source_id
    )
    assert (
        new_url != old_url and editor.request("GET", new_url, auth=False).content == original_part
    )
    project.mutate("POST", path + "/apply", json={"revision": reviewed["revision"]})
    assert [without_download(row) for row in project.get(SCENE).json()] == reviewed["projection"][
        "upserts"
    ]
    assert project.get(path).json()["state"] == "applied"
    editor.request("GET", new_url, 404, auth=False)


@pytest.mark.parametrize("transient", [False, True], ids=["upsert", "transient"])
def test_other_project_cannot_leave_an_occupied_placement_preview_ready(editor, transient):
    project = editor.project()
    other = editor.project(name="Foreign project must not be disclosed")
    one, two = (cube(project, name=name)["id"] for name in ("One", "Two"))
    path, independent = new_diff(project), new_diff(project)
    pin_id = path.split("/")[2]
    independent_id = independent.split("/")[2]
    collision = str(uuid4())
    content = glb_triangle()
    asset = upload(editor, content, "glb")
    create = add_model(collision)
    create["data"] = {"name": "Proposal-only model", "asset": reference(asset)}
    operations = [group(str(uuid4()), one, two), create]
    if transient:
        operations.append({"op": "delete_model", "object_id": collision})
    before = project.get(SCENE)
    draft = replace(editor, project, path, *operations).json()
    control = replace(editor, project, independent, group(str(uuid4()), one, two)).json()
    upserts = {row["id"] for row in draft["projection"]["upserts"]}
    assert (collision in upserts) is not transient
    guest = editor.request("GET", project.path + PUBLIC, auth=False).json()
    (file,) = guest["preview_assets"]
    url = file["download_url"]
    assert editor.request("GET", url, auth=False).content == content
    assert project.get(path).json() == draft
    assert_scene_unchanged(project, before)

    # An unrelated ID in the foreign project must not invalidate either draft or its file.
    other_path = new_diff(other)
    unrelated = replace(editor, other, other_path, add_model(str(uuid4()))).json()
    assert "projection" not in unrelated
    other.mutate("POST", other_path + "/apply", json={"revision": 1})
    assert project.get(path).json() == draft
    assert editor.request("GET", project.path + PUBLIC, auth=False).json() == guest
    assert editor.request("GET", url, auth=False).content == content

    # B claims the same globally unique PK through normal editor Apply. A is never replaced.
    claim = new_diff(other)
    replace(editor, other, claim, add_model(collision))
    other.mutate("POST", claim + "/apply", json={"revision": 1})
    foreign_scene = other.get(SCENE)
    assert collision in {row["id"] for row in foreign_scene.json()}
    assert_scene_unchanged(project, before)

    scoped = project.get(path).json()
    private = project.get(PRIVATE).json()
    guest_after = editor.request("GET", project.path + PUBLIC, auth=False).json()
    # Read the old exact stream even if discovery no longer offers the URL.
    stream = editor.client.get(editor.url + url)
    rejected = editor.request(
        "POST",
        project.path + path + "/apply",
        409,
        headers={"If-Match": before.headers["etag"]},
        json={"revision": 1},
    )
    assert_scene_unchanged(project, before)
    assert_scene_unchanged(other, foreign_scene)
    assert project.get(path).json() == scoped  # Failed Apply did not mutate the draft or receipt.
    for payload in (scoped, private, guest_after, stream.text, rejected.json()):
        wire = json.dumps(payload)
        assert other.id not in wire and claim.split("/")[2] not in wire
        assert "Foreign project must not be disclosed" not in wire

    assert private["proposals"] == guest_after["proposals"]
    by_pin = {proposal["pin_id"]: proposal for proposal in guest_after["proposals"]}
    assert by_pin[independent_id] == {
        "pin_id": independent_id,
        "pin_ids": [independent_id],
        **control,
    }
    assert (
        scoped["projection"] is None,
        by_pin[pin_id]["projection"] is None,
        guest_after["preview_assets"] == [],
        stream.status_code,
    ) == (True, True, True, 404)
    assert scoped == {**draft, "projection": None}
    assert by_pin[pin_id] == {"pin_id": pin_id, "pin_ids": [pin_id], **scoped}
    assert rejected.json()["detail"] == "The structural proposal no longer matches the scene"
    project.mutate("POST", independent + "/apply", json={"revision": 1})
