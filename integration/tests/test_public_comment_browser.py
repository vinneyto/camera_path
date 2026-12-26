"""Opt-in Chromium acceptance for the ordinary public project route.

Build frontend/ first; run with CP_TEST_PUBLIC_COMMENT_BROWSER=1 using the
backend test environment (which includes Pillow for the image fixtures).
"""

import hashlib
import json
import os
import socket
import struct
import subprocess
import time
from base64 import b64encode
from io import BytesIO
from pathlib import Path
from uuid import uuid4

import pytest
import test_approved_local_agent
import test_comment_annotations
from conftest import ROOT
from test_approved_local_agent import as_key
from test_comment_files import upload as attachment
from test_comment_threads import CREATE, note, pin_thread
from test_library import upload

capture = test_comment_annotations.capture
provision = test_approved_local_agent.provision


def preview_model(color=(0.01, 1, 0.02, 1)):
    # An unlit, double-sided tetrahedron identifiable in actual viewport pixels.
    a, b, c, d = (0, 1.4, 0), (-0.75, 0, 0.6), (0.75, 0, 0.6), (0, 0, -0.75)
    vertices = b"".join(struct.pack("<3f", *p) for p in (a, b, c, a, c, d, a, d, b, b, d, c))
    gltf = {
        "asset": {"version": "2.0"},
        "extensionsUsed": ["KHR_materials_unlit"],
        "scenes": [{"nodes": [0]}],
        "nodes": [{"mesh": 0}],
        "meshes": [{"primitives": [{"attributes": {"POSITION": 0}, "material": 0}]}],
        "materials": [
            {
                "extensions": {"KHR_materials_unlit": {}},
                "doubleSided": True,
                "pbrMetallicRoughness": {"baseColorFactor": color},
            }
        ],
        "accessors": [
            {
                "bufferView": 0,
                "componentType": 5126,
                "count": 12,
                "type": "VEC3",
                "min": [-0.75, 0, -0.75],
                "max": [0.75, 1.4, 0.6],
            }
        ],
        "buffers": [{"byteLength": len(vertices)}],
        "bufferViews": [{"buffer": 0, "byteLength": len(vertices)}],
    }
    metadata = json.dumps(gltf).encode()
    metadata += b" " * (-len(metadata) % 4)
    return (
        struct.pack(
            "<4sIII4s", b"glTF", 2, 28 + len(metadata) + len(vertices), len(metadata), b"JSON"
        )
        + metadata
        + struct.pack("<I4s", len(vertices), b"BIN\0")
        + vertices
    )


def synthetic_images():
    # The ordinary HTTP contract suite also collects this opt-in module.
    from PIL import Image, ImageDraw

    source = Image.new("RGB", (784, 448), "#162335")
    draw = ImageDraw.Draw(source)
    draw.polygon([(84, 321), (330, 122), (688, 191), (437, 387)], fill="#495d6e")
    draw.polygon([(362, 154), (510, 204), (411, 291), (267, 234)], fill="#8dadc2")
    draw.line([(296, 228), (498, 211), (486, 189), (499, 211), (475, 230)], fill="#ffa93e", width=9)
    draw.text((34, 32), "ANNOTATED STUDY   /   PROPOSED MODEL", fill="white", font_size=25)
    raster = Image.new("RGB", (760, 420), "#e2eef2")
    draw = ImageDraw.Draw(raster)
    draw.rectangle((66, 122, 674, 353), outline="#23435a", width=4)
    draw.line([(140, 306), (353, 154), (609, 301), (140, 306)], fill="#184e77", width=7)
    draw.text((34, 32), "REFERENCE   /   SILHOUETTE", fill="#102b41", font_size=30)
    screenshot, reference, pdf = BytesIO(), BytesIO(), BytesIO()
    source.save(screenshot, "PNG")
    raster.save(reference, "PNG")
    raster.save(pdf, "PDF")
    return screenshot.getvalue(), reference.getvalue(), pdf.getvalue()


@pytest.mark.skipif(
    os.environ.get("CP_TEST_PUBLIC_COMMENT_BROWSER") != "1",
    reason="requires a production Next build and Chromium",
)
def test_public_project_route_desktop_and_touch(editor, capture, provision):
    from PIL import Image

    frontend = ROOT / "frontend"
    build_id = (frontend / ".next/BUILD_ID").read_text().strip()
    p = editor.project("Public workshop — synthetic QA")
    screenshot, raster, pdf = synthetic_images()
    _, replay = capture
    replay.update(
        png_base64=b64encode(screenshot).decode(),
        raster_width=784,
        raster_height=448,
        css_width=784,
        css_height=448,
        strokes=[
            {
                "color": "#ffa93e",
                "width_css_px": 9,
                "points": [[0.38, 0.51], [0.64, 0.47], [0.62, 0.42]],
            }
        ],
    )
    saved = p.mutate(
        "POST",
        "/scene-objects",
        201,
        json={
            "primitive": '{"type":"cube","color":"#6999bd"}',
            "position": [0, -0.3, 0],
            "scale": [2.4, 0.45, 1.7],
        },
    ).json()
    pin = p.mutate(
        "POST",
        CREATE,
        201,
        json=note(
            "Review the green sculpture",
            position=[-0.4, 0.7, 0.72],
            annotation=replay,
            file_attachments=[attachment("Silhouette.png", raster)],
        ),
    ).json()["pin"]
    thread = pin_thread(pin["id"])
    p.mutate(
        "POST",
        thread,
        201,
        json=note(
            "Editor: keep the stand as saved.",
            file_attachments=[attachment("Workshop notes.pdf", pdf)],
        ),
    )
    key = provision(approved=False)
    as_key(
        editor,
        key,
        "PUT",
        p.path + thread + "/workflow",
        etag=p.get().headers["etag"],
        json={"status": "done", "solution": "The green sculpture is ready for review."},
    )
    conflict = p.mutate(
        "POST",
        CREATE,
        201,
        json=note(
            "Conflicting proposal",
            position=[0.7, 0.5, 0.72],
        ),
    ).json()["pin"]
    p.mutate("POST", CREATE, 201, json=note("Notes on the stand", position=[-1.25, 0.4, 0.72]))
    asset = upload(editor, preview_model(), "glb")
    editor.request(
        "PUT",
        p.path + thread + "/scene-diff",
        json={
            "revision": 0,
            "operations": [
                {
                    "op": "create_model",
                    "object_id": str(uuid4()),
                    "data": {
                        "name": "Green sculpture",
                        "asset": {"asset_id": asset["id"], "file_id": "main"},
                        "position": [-0.76, 0, 0],
                        "scale": [0.48, 0.48, 0.48],
                    },
                },
                {
                    "op": "create_model",
                    "object_id": str(uuid4()),
                    "data": {
                        "name": "Green sculpture — second placement",
                        "asset": {"asset_id": asset["id"], "file_id": "main"},
                        "position": [0.28, 0, 0],
                        "scale": [0.48, 0.48, 0.48],
                    },
                },
            ],
        },
    )
    editor.request(
        "PUT",
        p.path + pin_thread(conflict["id"]) + "/scene-diff",
        json={
            "revision": 0,
            "operations": [
                {"op": "delete_model", "object_id": saved["id"]},
                {"op": "update_model", "object_id": str(uuid4()), "changes": {"visible": False}},
            ],
        },
    )
    sibling = p.mutate(
        "POST", CREATE, 201, json=note("Healthy sibling proposal", position=[1.6, 0.4, 0.6])
    ).json()["pin"]
    sibling_asset = upload(editor, preview_model((1, 0.40, 0.05, 1)), "glb")
    editor.request(
        "PUT",
        p.path + pin_thread(sibling["id"]) + "/scene-diff",
        json={
            "revision": 0,
            "operations": [
                {
                    "op": "create_model",
                    "object_id": str(uuid4()),
                    "data": {
                        "name": "Healthy sibling",
                        "asset": {"asset_id": sibling_asset["id"], "file_id": "main"},
                        "position": [0.9, 0, 0],
                        "scale": [0.28, 0.28, 0.28],
                    },
                },
            ],
        },
    )
    initial = p.get("/scene-objects")
    reader = editor.request("GET", p.path + "/public-comment-scene-diffs", auth=False).json()
    urls = {file["asset_id"]: file["download_url"] for file in reader["preview_assets"]}
    sky = editor.project("Public panorama — synthetic QA")
    sky_pin = sky.mutate(
        "POST", CREATE, 201, json=note("Review the violet panorama", position=[0, 0.5, 0])
    ).json()["pin"]
    image = BytesIO()
    Image.new("RGB", (64, 32), "#b028dd").save(image, "PNG")
    png = image.getvalue()
    sky_asset = upload(editor, png, "png")
    editor.request(
        "PUT",
        sky.path + pin_thread(sky_pin["id"]) + "/scene-diff",
        json={
            "revision": 0,
            "operations": [
                {
                    "op": "set_skybox",
                    "object_id": str(uuid4()),
                    "asset": {"asset_id": sky_asset["id"], "file_id": "main"},
                },
            ],
        },
    )
    sky_initial = sky.get("/scene-objects")
    sky_reader = editor.request("GET", sky.path + "/public-comment-scene-diffs", auth=False).json()
    [sky_file] = sky_reader["preview_assets"]

    stalled = editor.project("Stalled panorama — synthetic QA")
    for text, position, operation in (
        (
            "Review the stalled panorama",
            [0.8, 0.5, 0.7],
            {"op": "set_skybox", "asset": {"asset_id": sky_asset["id"], "file_id": "main"}},
        ),
        (
            "Review the independent sculpture",
            [-0.8, 0.5, 0.7],
            {
                "op": "create_model",
                "data": {
                    "name": "Independent green sculpture",
                    "asset": {"asset_id": asset["id"], "file_id": "main"},
                    "position": [-0.65, 0, 0],
                    "scale": [0.48, 0.48, 0.48],
                },
            },
        ),
    ):
        target = stalled.mutate("POST", CREATE, 201, json=note(text, position=position)).json()
        editor.request(
            "PUT",
            stalled.path + pin_thread(target["pin"]["id"]) + "/scene-diff",
            json={"revision": 0, "operations": [{**operation, "object_id": str(uuid4())}]},
        )
    stalled_initial = stalled.get("/scene-objects")
    stalled_reader = editor.request(
        "GET", stalled.path + "/public-comment-scene-diffs", auth=False
    ).json()
    stalled_urls = {
        file["format"]: file["download_url"] for file in stalled_reader["preview_assets"]
    }
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    output = Path(os.environ.get("CP_COMMENT_PUBLIC_EVIDENCE", editor.directory))
    env = {
        k: os.environ[k] for k in ("PATH", "HOME", "LANG", "TMPDIR", "CHROMIUM") if k in os.environ
    }
    env.update(
        NEXT_TELEMETRY_DISABLED="1",
        CAMERA_PATH_BACKEND_URL=editor.url,
        CP_PUBLIC_COMMENT_TOKEN=editor.token,
        CP_PUBLIC_COMMENT_CONFIG=json.dumps(
            {
                "origin": f"http://127.0.0.1:{port}",
                "output": str(output),
                "buildId": build_id,
                "project": p.id,
                "pin": pin["id"],
                "conflict": conflict["id"],
                "modelUrl": urls[asset["id"]],
                "siblingUrl": urls[sibling_asset["id"]],
                "revision": initial.headers["etag"],
                "pdfHash": hashlib.sha256(pdf).hexdigest(),
                "modelHash": hashlib.sha256(preview_model()).hexdigest(),
                "panorama": {
                    "project": sky.id,
                    "url": sky_file["download_url"],
                    "hash": hashlib.sha256(png).hexdigest(),
                },
                "stalledPanorama": {
                    "project": stalled.id,
                    "url": stalled_urls["png"],
                    "siblingUrl": stalled_urls["glb"],
                    "hash": hashlib.sha256(png).hexdigest(),
                },
            }
        ),
    )
    with (editor.directory / "next.log").open("w") as log:
        server = subprocess.Popen(
            [
                "node",
                "node_modules/next/dist/bin/next",
                "start",
                "-H",
                "127.0.0.1",
                "-p",
                str(port),
            ],
            cwd=frontend,
            env=env,
            stdout=log,
            stderr=subprocess.STDOUT,
        )
        try:
            deadline = time.monotonic() + 45
            while server.poll() is None and time.monotonic() < deadline:
                try:
                    with socket.create_connection(("127.0.0.1", port), timeout=1):
                        break
                except OSError:
                    time.sleep(0.1)
            else:
                pytest.fail(f"Production Next did not start: {log.name}")
            subprocess.run(
                ["node", "scripts/public-comment-browser.mjs"],
                cwd=frontend,
                check=True,
                timeout=360,
                env=env,
            )
        finally:
            server.terminate()
            try:
                server.wait(timeout=10)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait()
    final = p.get("/scene-objects")
    assert final.content == initial.content
    assert final.headers["etag"] == initial.headers["etag"]
    sky_final = sky.get("/scene-objects")
    assert sky_final.content == sky_initial.content
    assert sky_final.headers["etag"] == sky_initial.headers["etag"]
    stalled_final = stalled.get("/scene-objects")
    assert stalled_final.content == stalled_initial.content
    assert stalled_final.headers["etag"] == stalled_initial.headers["etag"]
