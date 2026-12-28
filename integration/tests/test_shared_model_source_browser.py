"""Exercise the shared source owner in the mounted editor with real Library HTTP."""

import json
import os
import struct
import subprocess
from urllib.parse import urlsplit
from uuid import uuid4

import pytest
from conftest import ROOT
from test_comment_threads import CREATE, note, pin_thread
from test_library import upload


def triangle(rgb):
    vertices = struct.pack("<9f", -0.5, -0.4, 0, 0.5, -0.4, 0, 0, 0.5, 0)
    document = {
        "asset": {"version": "2.0"},
        "scenes": [{"nodes": [0]}],
        "nodes": [{"mesh": 0}],
        "meshes": [{"primitives": [{"attributes": {"POSITION": 0}, "material": 0}]}],
        "materials": [
            {
                "extensions": {"KHR_materials_unlit": {}},
                "pbrMetallicRoughness": {"baseColorFactor": [*rgb, 1]},
            }
        ],
        "extensionsUsed": ["KHR_materials_unlit"],
        "accessors": [
            {
                "bufferView": 0,
                "componentType": 5126,
                "count": 3,
                "type": "VEC3",
                "min": [-0.5, -0.4, 0],
                "max": [0.5, 0.5, 0],
            }
        ],
        "buffers": [{"byteLength": len(vertices)}],
        "bufferViews": [{"buffer": 0, "byteLength": len(vertices)}],
    }
    metadata = json.dumps(document).encode()
    metadata += b" " * (-len(metadata) % 4)
    return (
        struct.pack(
            "<4sIII4s", b"glTF", 2, 28 + len(metadata) + len(vertices), len(metadata), b"JSON"
        )
        + metadata
        + struct.pack("<I4s", len(vertices), b"BIN\0")
        + vertices
    )


def green_splat():
    fields = "x y z f_dc_0 f_dc_1 f_dc_2 opacity scale_0 scale_1 scale_2 rot_0 rot_1 rot_2 rot_3"
    header = "ply\nformat binary_little_endian 1.0\nelement vertex 3\n"
    header += "".join(f"property float {name}\n" for name in fields.split()) + "end_header\n"
    return header.encode() + b"".join(
        struct.pack("<14f", x, y, 0, -1.65, 1.65, -1.65, 4, -2.35, -2.35, -2.35, 1, 0, 0, 0)
        for x, y in [(-0.15, 0), (0.15, 0), (0, 0.14)]
    )


def binary_file(asset):
    return {
        "asset_id": asset["id"],
        "file_id": asset["primary_file_id"],
    }


@pytest.mark.skipif(os.environ.get("CP_TEST_MODEL_CACHE") != "1", reason="requires Chromium")
def test_shared_model_source_browser(editor):
    project, alternate = editor.project("Model cache"), editor.project("Other project")
    race = editor.project("Renewed model leases")
    glb = upload(editor, triangle([1, 0.012, 0.012]), "glb")
    splat = upload(editor, green_splat(), "ply")
    replacement = upload(editor, triangle([0.012, 0.012, 1]), "glb")
    left = [-1.15, -0.55, 0]
    right = [1.15, -0.55, 0]
    lift_left = [-1.15, 0.55, 0]
    lift_right = [1.15, 0.55, 0]

    def proposal(title, position, placements):
        pin = project.mutate("POST", CREATE, 201, json=note(title, position=position)).json()["pin"]
        path = project.path + pin_thread(pin["id"]) + "/scene-diff"
        operations = [
            {
                "op": "create_model",
                "object_id": str(uuid4()),
                "data": {
                    "name": name,
                    "asset": binary_file(asset),
                    "position": point,
                },
            }
            for name, asset, point in placements
        ]
        draft = editor.request("PUT", path, json={"revision": 0, "operations": operations}).json()
        return path, draft, [op["object_id"] for op in operations]

    main, main_draft, ids = proposal(
        "Primary cache models",
        [-0.5, 1.45, 0],
        [
            ("Red GLB", glb, left),
            ("Green PLY", splat, right),
        ],
    )
    peer, peer_draft, duplicates = proposal(
        "Duplicate placements",
        [0.75, 1.35, 0],
        [
            ("Second GLB", glb, lift_left),
            ("Second PLY", splat, lift_right),
        ],
    )
    alternate_id = alternate.mutate(
        "POST",
        "/scene-objects",
        201,
        json={
            "library_asset_id": glb["id"],
            "position": left,
        },
    ).json()["id"]
    race_first = [
        race.mutate(
            "POST",
            "/scene-objects",
            201,
            json={"library_asset_id": asset["id"], "position": point},
        ).json()["id"]
        for asset, point in [(glb, left), (splat, right)]
    ]
    first_session = editor.token
    second_session = editor.login()
    assert first_session != second_session
    config = {
        "backend": editor.url,
        "project": project.id,
        "alternate": alternate.id,
        "alternateId": alternate_id,
        "race": race.id,
        "raceFirst": race_first,
        "raceAssets": [glb["id"], splat["id"]],
        "applyPath": main + "/apply",
        "peer": peer,
        "peerRevision": peer_draft["revision"],
        "first": ids,
        "duplicates": duplicates,
        "points": [left, right, lift_left, lift_right],
        "replacement": binary_file(replacement),
        "assetPaths": [urlsplit(a["download_url"]).path for a in [glb, splat, replacement]],
    }
    subprocess.run(
        ["node", "scripts/shared-model-cache-browser.mjs"],
        cwd=ROOT / "frontend",
        check=True,
        timeout=190,
        env={
            **os.environ,
            "CP_MODEL_CACHE_FIXTURE": json.dumps(config),
            "CP_MODEL_CACHE_EDITOR": first_session,
            "CP_MODEL_CACHE_SECOND_EDITOR": second_session,
        },
    )
    saved = project.get("/scene-objects").json()
    assert {obj["id"]: obj["position"] for obj in saved} == dict(
        zip(ids, [left, right], strict=True)
    )
    assert next(obj for obj in saved if obj["id"] == ids[0])["library_asset_id"] == glb["id"]
    assert next(obj for obj in saved if obj["id"] == ids[1])["library_asset_id"] == splat["id"]
    receipt = editor.request("GET", main).json()["receipt"]
    assert receipt["revision"] == main_draft["revision"]
    assert receipt["applied_scene_revision"] == receipt["reviewed_scene_revision"] + 1
    assert editor.request("GET", peer).json()["state"] == "draft"
    race_saved = race.get("/scene-objects").json()
    assert len({obj["id"] for obj in race_saved}) == len(race_saved) == 4
    assert {
        tuple(obj["position"]): (obj["library_asset_id"], obj["library_asset_file_id"])
        for obj in race_saved
    } == {
        tuple(point): (asset["id"], asset["primary_file_id"])
        for asset, point in [(glb, left), (splat, right), (glb, lift_left), (splat, lift_right)]
    }
