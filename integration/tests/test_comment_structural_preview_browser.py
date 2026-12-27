"""Mounted Before/After of a real server-owned GLB decomposition."""

import json
import os
import struct
import subprocess
from hashlib import sha256
from urllib.parse import urlsplit

import pytest
from conftest import ROOT
from test_comment_placement_preview_browser import triangle
from test_comment_scene_decomposition import command, place, unpack_glb, without_download
from test_comment_scene_diff import replace
from test_comment_scene_groups import PRIVATE, PUBLIC, SCENE, assert_scene_unchanged, ungroup
from test_comment_threads import CREATE, PINS, note, pin_thread
from test_library import upload


def structural_glb():
    document, binary = unpack_glb(triangle(0.8, [0.19, 0.65, 0.9, 1]))
    # Distinct top-level branches at nonzero offsets; asymmetric Z avoids a
    # false positive from rendering both children at the source's origin.
    document["scenes"][0]["nodes"] = [0, 1]
    document["nodes"] = [
        {"mesh": 0, "name": "West", "translation": [-2, 0, 0]},
        {"mesh": 0, "name": "East", "translation": [2, 0, 1]},
    ]
    metadata = json.dumps(document).encode()
    metadata += b" " * (-len(metadata) % 4)
    return (
        struct.pack(
            "<4sIII4s", b"glTF", 2, 20 + len(metadata) + len(binary), len(metadata), b"JSON"
        )
        + metadata
        + binary
    )


@pytest.mark.skipif(os.environ.get("CP_TEST_STRUCTURAL_PREVIEW") != "1", reason="requires Chromium")
@pytest.mark.parametrize("case", ["guest", "before", "after"])
def test_structural_proposal_browser(editor, case):
    project = editor.project(f"Structural comparison: {case}")
    raw_glb = structural_glb()
    asset = upload(editor, raw_glb, "glb")
    source = place(project, asset, position=[0, 0.75, 0])

    def cube(position):
        return project.mutate(
            "POST",
            SCENE,
            201,
            json={"primitive": '{"type":"cube","color":"#44b077"}', "position": position},
        ).json()["id"]

    peer = cube([0, -1.5, 0])
    unchanged = cube([0, 2.8, 0])
    independent_model = cube([-3.6, -1.1, 0])
    container = project.mutate(
        "POST", SCENE + "/group", 201, json={"object_ids": [source["id"], peer]}
    ).json()["id"]
    title = "Split the saved GLB"
    pin = project.mutate(
        "POST",
        CREATE,
        201,
        json=note(title, position=[-2.45, 0.45, 0], scene_object_id=source["id"]),
    ).json()["pin"]["id"]
    other = project.mutate(
        "POST", CREATE, 201, json=note("Independent preview", position=[-3.1, 2, 0])
    ).json()["pin"]["id"]
    scene = project.get(SCENE)
    saved_pins = project.get(PINS).content
    draft_path = pin_thread(pin) + "/scene-diff"
    other_path = pin_thread(other) + "/scene-diff"
    draft = replace(editor, project, draft_path, ungroup(container), command(source["id"]))
    etag = scene.headers["etag"]
    revision = draft.json()["revision"]
    projection = draft.json()["projection"]
    assert projection["scene_revision"] == int(etag.strip('"'))
    assert projection["removed_object_ids"] == [container]
    rows = {row["id"]: row for row in projection["upserts"]}
    assert rows[source["id"]]["group"] and rows[source["id"]]["parent_id"] is None
    assert rows[peer]["parent_id"] is None
    assert independent_model not in rows
    parts = {
        row["library_asset_file_id"]: row
        for row in rows.values()
        if row["parent_id"] == source["id"]
    }
    assert len(parts) == 2
    (derived,) = {row["library_asset_id"] for row in parts.values()}
    assert derived != asset["id"]
    metadata = editor.request("GET", f"/api/v1/library/{derived}").json()
    # Appending a new object shares the structural delta's sort slot. Move a
    # separate saved root in place so the control is genuinely disjoint.
    independent_position = [-3.6, 1.15, 0]
    independent = {
        "op": "update_model",
        "object_id": independent_model,
        "changes": {"position": independent_position},
    }
    other_draft = replace(editor, project, other_path, independent)
    public = editor.request("GET", project.path + PUBLIC, auth=False).json()
    assert {item["pin_id"] for item in public["proposals"]} == {pin, other}
    assert public["proposals"] == project.get(PRIVATE).json()["proposals"]
    assert (
        next(item for item in public["proposals"] if item["pin_id"] == pin)["projection"]
        == projection
    )
    files = {item["file_id"]: item["download_url"] for item in public["preview_assets"]}
    assert files.keys() == parts.keys()
    exact = {}
    editor_urls = {}
    for file in metadata["files"]:
        raw = editor.request("GET", files[file["id"]], auth=False).content
        assert raw == editor.request("GET", file["download_url"]).content
        assert sha256(raw).hexdigest() == file["sha256"]
        exact[file["id"]] = raw
        editor_urls[file["id"]] = file["download_url"]
    for scoped in files.values():
        editor.request(
            "GET", scoped.replace(f"/{revision}/files/", f"/{revision + 1}/files/"), 404, auth=False
        )
    apply_path = project.path + draft_path + "/apply"
    editor.request(
        "POST", apply_path, 401, auth=False, headers={"If-Match": etag}, json={"revision": revision}
    )
    assert_scene_unchanged(project, scene)
    capture = os.environ.get("CP_STRUCTURAL_CAPTURE_DIR")
    config = {
        "project": project.id,
        "backend": editor.url,
        "structuralCase": case,
        "capture": capture,
        "title": title,
        "source": source["id"],
        "sourcePath": urlsplit(source["download_url"]).path,
        "sourceHash": sha256(raw_glb).hexdigest(),
        "unchanged": unchanged,
        "independent": independent_model,
        "independentPosition": independent_position,
        "parts": sorted(
            [
                {
                    "id": row["id"],
                    "point": [row["local_matrix"][12], 0.65, row["local_matrix"][14]],
                    "path": urlsplit((files if case == "guest" else editor_urls)[file_id]).path,
                    "sha256": sha256(exact[file_id]).hexdigest(),
                }
                for file_id, row in parts.items()
            ],
            key=lambda part: part["point"][0],
        ),
        "applyPath": apply_path,
        "etag": etag,
        "revision": revision,
        "proposalId": draft.json()["proposal_id"],
        "sceneBody": scene.text,
        "draftBody": draft.text,
        "otherDraftPath": project.path + other_path,
        "otherDraftBody": other_draft.text,
        "pinBody": saved_pins.decode(),
    }
    subprocess.run(
        ["node", "scripts/scene-review-http-browser.mjs"],
        cwd=ROOT / "frontend",
        check=True,
        timeout=160,
        env={
            **os.environ,
            "CP_REVIEW_HTTP_TOKEN": editor.token,
            "CP_REVIEW_HTTP_CONFIG": json.dumps(config),
        },
    )

    assert project.get(other_path).content == other_draft.content
    if case == "guest" or capture:
        assert_scene_unchanged(project, scene)
        assert project.get(draft_path).content == draft.content
        assert project.get(PINS).content == saved_pins
        return

    after = project.get(SCENE)
    expected_revision = int(etag.strip('"')) + 1
    assert after.headers["etag"] == f'"{expected_revision}"'
    expected = {row["id"]: without_download(row) for row in scene.json()}
    del expected[container]
    expected.update(rows)
    # Compare serialized numeric fields exactly and ignore only transport URLs.
    assert json.dumps(
        [without_download(row) for row in after.json()], sort_keys=True
    ) == json.dumps(sorted(expected.values(), key=lambda row: row["sort_order"]), sort_keys=True)
    receipt = {
        "revision": revision,
        "reviewed_scene_revision": int(etag.strip('"')),
        "applied_scene_revision": expected_revision,
    }
    assert project.get(draft_path).json() == {
        "state": "applied",
        "proposal_id": draft.json()["proposal_id"],
        "revision": revision,
        "operations": [],
        "receipt": receipt,
    }
    assert project.get(pin_thread(pin)).json()["pin"]["scene_object_id"] == source["id"]
    assert [row["pin_id"] for row in project.get(PRIVATE).json()["proposals"]] == [other]
    download_by_file = {row["library_asset_file_id"]: row["download_url"] for row in after.json()}
    for file_id, raw in exact.items():
        assert editor.request("GET", download_by_file[file_id]).content == raw
        editor.request("GET", files[file_id], 404, auth=False)
    assert editor.request("GET", source["download_url"], auth=False).content == raw_glb
