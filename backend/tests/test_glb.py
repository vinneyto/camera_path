import json
import struct
from io import BytesIO
from pathlib import Path

import pytest
from httpx import ASGITransport, AsyncClient
from PIL import Image
from test_auth import PASSWORD, SECRET, sign_in
from test_scene_objects import mutate

from camera_path.api import create_app
from camera_path.config import Settings


def textured_glb(change=None) -> bytes:
    png = BytesIO()
    texture = Image.new("RGB", (2, 2))
    texture.putdata([(255, 48, 8), (44, 244, 64), (255, 32, 8), (32, 224, 64)])
    texture.save(png, format="PNG")
    image = png.getvalue()
    binary = (
        struct.pack("<12f", -1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0)
        + struct.pack("<8f", 0, 0, 1, 0, 1, 1, 0, 1)
        + struct.pack("<6H", 0, 1, 2, 0, 2, 3)
        + image
    )
    document = {
        "asset": {"version": "2.0"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"children": [1]}, {"mesh": 0}],
        "meshes": [
            {
                "primitives": [
                    {"attributes": {"POSITION": 0, "TEXCOORD_0": 1}, "indices": 2, "material": 0}
                ]
            }
        ],
        "materials": [
            {
                "doubleSided": True,
                "pbrMetallicRoughness": {
                    "baseColorTexture": {"index": 0},
                    "metallicFactor": 0,
                    "roughnessFactor": 1,
                },
            }
        ],
        "textures": [{"source": 0}],
        "images": [{"bufferView": 3, "mimeType": "image/png"}],
        "buffers": [{"byteLength": len(binary)}],
        "bufferViews": [
            {"buffer": 0, "byteOffset": offset, "byteLength": length}
            for offset, length in [(0, 48), (48, 32), (80, 12), (92, len(image))]
        ],
        "accessors": [
            {
                "bufferView": 0,
                "componentType": 5126,
                "count": 4,
                "type": "VEC3",
                "min": [-1, -1, 0],
                "max": [1, 1, 0],
            },
            {"bufferView": 1, "componentType": 5126, "count": 4, "type": "VEC2"},
            {"bufferView": 2, "componentType": 5123, "count": 6, "type": "SCALAR"},
        ],
    }
    if change is not None:
        document.update(change)
    source = json.dumps(document).encode()
    source += b" " * (-len(source) % 4)
    binary += b"\0" * (-len(binary) % 4)
    return (
        struct.pack("<4sII", b"glTF", 2, 28 + len(source) + len(binary))
        + struct.pack("<I4s", len(source), b"JSON")
        + source
        + struct.pack("<I4s", len(binary), b"BIN\0")
        + binary
    )


@pytest.fixture
async def library_app(tmp_path: Path):
    settings = Settings(
        _env_file=None,
        database_url=f"sqlite+aiosqlite:///{tmp_path / 'glb.sqlite3'}",
        library_directory=tmp_path / "library",
        auth_second_factor="off",
        jwt_secret=SECRET,
    )
    app = create_app(settings)
    try:
        await app.state.project_repository.initialize()
        await app.state.auth_service.create_editor("leonid@example.com", PASSWORD)
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            client.headers["Authorization"] = f"Bearer {await sign_in(client)}"
            yield settings, client
    finally:
        await app.state.project_repository.close()


async def stage_upload(client, data):
    response = await client.post(
        "/api/v1/library/uploads",
        json={"name": "Textured.glb", "format": "glb", "size_bytes": len(data)},
    )
    assert response.status_code == 201, response.text
    upload = response.json()
    assert (await client.put(upload["upload_url"], content=data)).status_code == 204
    return upload


async def test_glb_publication_and_editable_instances(library_app):
    settings, client = library_app
    data = textured_glb()
    upload = await stage_upload(client, data)
    asset = await client.post(f"/api/v1/library/{upload['id']}/complete")
    assert asset.status_code == 200, asset.text
    asset = asset.json()
    assert asset["format"] == asset["files"][0]["format"] == "glb"
    created = await client.post("/api/v1/projects", json={"name": "Scene"})
    url = f"/api/v1/projects/{created.json()['id']}/scene-objects"
    primitive = (await mutate(client, url, data={"primitive": '{"type":"cube"}'})).json()
    first = (await mutate(client, url, data={"library_asset_id": asset["id"]})).json()
    second = (await mutate(client, url, data={"library_asset_id": asset["id"]})).json()
    assert first["format"] == second["format"] == "glb"
    assert first["id"] != second["id"]
    patch = {
        "name": "  Textured child  ",
        "parent_id": primitive["id"],
        "visible": False,
        "position": [1, 2, 3],
        "quaternion": [0, 1, 0, 0],
        "scale": [3, 2, 1],
    }
    await mutate(client, f"{url}/{first['id']}", "PATCH", patch, 200)
    await mutate(client, f"{url}/{first['id']}", "PATCH", {"name": "  "}, 422)
    restarted = create_app(settings)
    try:
        async with AsyncClient(
            transport=ASGITransport(app=restarted), base_url="http://test"
        ) as public:
            listed = await public.get(url)
            assert listed.status_code == 200, listed.text
            parent, changed, unchanged = listed.json()
            assert parent == primitive and unchanged == second
            assert changed == {**first, **patch, "name": "Textured child"}
            assert (
                await public.patch(
                    f"{url}/{first['id']}",
                    json={"name": "Anonymous"},
                    headers={"If-Match": listed.headers["etag"]},
                )
            ).status_code == 401
            download = await public.get(changed["download_url"])
            assert download.headers["content-type"] == "model/gltf-binary"
            assert download.content == data
    finally:
        await restarted.state.project_repository.close()
    await mutate(client, f"{url}/{first['id']}", "DELETE", expected=204)
    assert (await client.get(url)).json() == [primitive, {**second, "sort_order": 1}]
    assert (await client.get(asset["download_url"])).content == data


@pytest.mark.parametrize(
    ("change", "detail"),
    [
        ({"images": [{"uri": "https://example.test/texture.png"}]}, "embed"),
        ({"buffers": [{"uri": "mesh.bin", "byteLength": 100}]}, "embed"),
        ({"bufferViews": [{"buffer": 0, "byteLength": 999999}]}, "beyond"),
        ({"extensionsRequired": ["KHR_draco_mesh_compression"]}, "unsupported"),
        ({"nodes": [{"children": [0]}]}, "hierarchy"),
        ({"asset": {"version": "1.0"}}, "glTF 2.0"),
    ],
)
async def test_invalid_glb_cannot_be_published(library_app, change, detail):
    _, client = library_app
    upload = await stage_upload(client, textured_glb(change))
    rejected = await client.post(f"/api/v1/library/{upload['id']}/complete")
    assert rejected.status_code == 422, rejected.text
    assert detail in rejected.json()["detail"]
    assert (await client.get("/api/v1/library")).json() == []
    assert (await client.get(upload["upload_url"])).status_code == 404
