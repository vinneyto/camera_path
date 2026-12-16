import json
import math
import sqlite3
import struct
import subprocess
from uuid import uuid4

import pytest
from conftest import ROOT
from test_chat_assets import PNG
from test_cli_inference import WORKERS, attempt_path, pair, worker_request
from test_library import gaussian_ply, upload
from test_pass_inference import manifest, register_pass_worker, stage
from test_pass_jobs import JOBS, definition, pass_
from websockets.sync.client import connect


def glb_triangle(*, bounds=True):
    accessor = {"bufferView": 0, "componentType": 5126, "count": 3, "type": "VEC3"}
    if bounds:
        accessor.update(min=[0, 0, 0], max=[2, 1, 0])
    document = {
        "asset": {"version": "2.0"},
        "scenes": [{"nodes": [0]}],
        "nodes": [{"children": [1], "translation": [3, 4, 5]}, {"mesh": 0, "scale": [2, 3, 1]}],
        "meshes": [{"primitives": [{"attributes": {"POSITION": 0}}]}],
        "accessors": [accessor],
        "buffers": [{"byteLength": 36}],
        "bufferViews": [{"buffer": 0, "byteLength": 36}],
    }
    metadata = json.dumps(document).encode()
    metadata += b" " * (-len(metadata) % 4)
    vertices = struct.pack("<9f", 0, 0, 0, 2, 0, 0, 0, 1, 0)
    return (
        struct.pack(
            "<4sIII4s", b"glTF", 2, 28 + len(metadata) + len(vertices), len(metadata), b"JSON"
        )
        + metadata
        + struct.pack("<I4s", len(vertices), b"BIN\0")
        + vertices
    )


def test_upload_persists_file_local_bounds_or_null(editor):
    cases = [
        ("glb", glb_triangle(), {"min": [3, 4, 5], "max": [7, 7, 5]}),
        ("glb", glb_triangle(bounds=False), None),
        ("ply", gaussian_ply((-5, 2, 10), (6, 3, 12)), {"min": [-5, 2, 10], "max": [6, 3, 12]}),
        ("png", PNG, None),
    ]
    for fmt, data, expected in cases:
        asset = upload(editor, data, fmt)
        assert asset["bbox"] is None  # The legacy upload-level field is unchanged.
        assert asset["files"][0]["bbox"] == expected
        assert editor.request("GET", f"/api/v1/library/{asset['id']}", auth=False).json() == asset


def test_optional_byte_backfill_is_idempotent_and_refreshes_exact_project(editor):
    b = editor
    asset = upload(b, glb_triangle(), "glb")
    with sqlite3.connect(b.directory / "db.sqlite3") as connection:
        connection.execute(
            "UPDATE library_asset_files SET bbox=NULL WHERE asset_id=?", (asset["id"],)
        )
    project = b.project()
    unrelated = b.project("Unrelated")
    unrelated_etag = unrelated.get().headers["etag"]
    project.mutate("POST", "/scene-objects", 201, json={"library_asset_id": asset["id"]})
    before = project.get()
    assert before.json()["bbox"] is None
    argv = [
        str(ROOT / "backend/.venv/bin/python"),
        "-m",
        "camera_path.library_bounds_backfill",
        asset["id"],
        "main",
    ]
    first = subprocess.check_output(argv, cwd=b.directory, env=b.env, text=True, timeout=20)
    assert first.strip() == "Bounds persisted."
    after = project.get()
    assert after.json()["bbox"] == asset["files"][0]["bbox"]
    assert after.headers["etag"] != before.headers["etag"]
    second = subprocess.check_output(argv, cwd=b.directory, env=b.env, text=True, timeout=20)
    assert second.startswith("No change:")
    assert project.get().headers["etag"] == after.headers["etag"]
    assert unrelated.get().headers["etag"] == unrelated_etag


def test_generated_sibling_bounds_transform_and_shrink_without_downloads(editor):
    b = editor
    job = b.request(
        "POST",
        JOBS,
        201,
        json={"definition": definition(pass_("model", "generate_3dgs", prompt="A chair"))},
    ).json()
    bearer = pair(b)
    register_pass_worker(b, bearer)
    job_path = f"{JOBS}/{job['id']}"
    path = attempt_path(job["id"])
    model = path + "/passes/model"
    url = b.url.replace("http:", "ws:", 1) + WORKERS + "/commands"
    with connect(url, additional_headers=bearer, open_timeout=5) as commands:
        b.request("POST", job_path + "/start")
        assert json.loads(commands.recv(timeout=5))["job_id"] == job["id"]
        claim = worker_request(b, bearer, "POST", path + "/claim", json={"claim_id": str(uuid4())})
        attempt = {"attempt_id": claim.json()["attempt_id"]}
        worker_request(b, bearer, "POST", model + "/start", json=attempt)
        small = stage(b, bearer, model, attempt, "ply", gaussian_ply((0, 0, 0), (1, 2, 1)))
        large = stage(
            b, bearer, model, attempt, "ply", gaussian_ply((0, -1, -2), (4, 2, 3)), file_id="large"
        )
        legacy = {"min": [-99, -99, -99], "max": [99, 99, 99]}
        body = manifest(attempt, "Two sibling files", small, bbox=legacy)
        body["upload_ids"].append(large)
        asset = worker_request(b, bearer, "POST", model + "/publish", json=body).json()
        worker_request(
            b,
            bearer,
            "POST",
            model + "/complete",
            json={**attempt, "outputs": {"model": [{"asset_id": asset["id"]}]}},
        )

    files = {f["id"]: f for f in asset["files"]}
    assert asset["bbox"] == legacy
    assert {key: item["bbox"] for key, item in files.items()} == {
        "main": {"min": [0, 0, 0], "max": [1, 2, 1]},
        "large": {"min": [0, -1, -2], "max": [4, 2, 3]},
    }
    # Delete only fixture bytes, leaving the published metadata and scene binding valid.
    objects = list((b.directory / "library").glob("*.ply"))
    assert len(objects) == len(files) == 2
    for obj in objects:
        obj.unlink()
    for file in files.values():
        b.request("GET", file["download_url"], 404, auth=False)

    p = b.project()
    h = math.sqrt(0.5)
    parent = p.mutate(
        "POST",
        "/scene-objects",
        201,
        json={
            "primitive": '{"type":"cube"}',
            "position": [10, 0, 0],
            "quaternion": [0, 0, h, h],
            "scale": [2, 3, 1],
        },
    ).json()
    p.mutate(
        "POST",
        "/scene-objects",
        201,
        json={
            "library_asset_id": asset["id"],
            "library_asset_file_id": "main",
            "position": [1, 0, 0],
            "quaternion": [0, 0, 0, 1],
            "scale": [1, 1, 1],
        },
    )
    transformed = p.mutate(
        "POST",
        "/scene-objects",
        201,
        json={
            "library_asset_id": asset["id"],
            "library_asset_file_id": "large",
            "parent_id": parent["id"],
            "position": [3, 0, 0],
            "quaternion": [0, 0, h, h],
            "scale": [2, 1, 1],
        },
    )
    first_read = b.request("GET", p.path, auth=False)
    assert first_read.headers["etag"] == transformed.headers["etag"]
    assert first_read.json()["bbox"]["min"] == pytest.approx([-14, -1, -2])
    assert first_read.json()["bbox"]["max"] == pytest.approx([11.5, 8, 3])

    deleted = p.mutate("DELETE", f"/scene-objects/{transformed.json()['id']}", 204)
    shrunk = p.get()
    assert shrunk.headers["etag"] == deleted.headers["etag"] != transformed.headers["etag"]
    assert shrunk.json()["bbox"]["min"] == pytest.approx([1, -1, -0.5])
    assert shrunk.json()["bbox"]["max"] == pytest.approx([11.5, 2, 1])

    unknown = upload(b)
    assert unknown["files"][0]["bbox"] is None
    p.mutate("POST", "/scene-objects", 201, json={"library_asset_id": unknown["id"]})
    assert p.get().json()["bbox"] is None
