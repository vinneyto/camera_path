import struct
import zlib

from test_library import upload


def _png(width=32, height=16, rgb=b"\x3b\x76\xa8"):
    def chunk(kind, data):
        return (
            struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
        )

    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress((b"\x00" + rgb * width) * height))
        + chunk(b"IEND", b"")
    )


def test_skybox_replaces_in_place_and_survives_restart_without_a_copy(editor):
    first = upload(editor, _png(), "png")
    second_bytes = _png(rgb=b"\x5c\x34\x67")
    second = upload(editor, second_bytes, "png")
    p = editor.project()
    model = p.mutate("POST", "/scene-objects", 201, json={"primitive": '{"type":"cube"}'})
    bounds = p.get().json()["bbox"]
    assert bounds is not None

    skybox = p.mutate(
        "POST", "/scene-objects", 201, json={"skybox": True, "library_asset_id": first["id"]}
    ).json()
    path = f"/scene-objects/{skybox['id']}"
    assert skybox["skybox"] and skybox["visible"] and skybox["format"] == "png"
    assert skybox["library_asset_file_id"] == first["primary_file_id"]
    assert p.get().json()["bbox"] == bounds

    replacement = p.mutate("PATCH", path, json={"library_asset_id": second["id"]}).json()
    assert replacement["id"] == skybox["id"]
    assert replacement["library_asset_id"] == second["id"]
    assert replacement["library_asset_file_id"] == second["primary_file_id"]
    assert editor.client.get(replacement["download_url"]).content == second_bytes

    editor.stop()
    editor.start()
    objects = editor.request("GET", p.path + "/scene-objects", auth=False).json()
    assert [obj["id"] for obj in objects] == [model.json()["id"], skybox["id"]]
    assert objects[1]["library_asset_id"] == second["id"] and objects[1]["visible"]
    assert p.get().json()["bbox"] == bounds
    assert not p.mutate("PATCH", path, json={"visible": False}).json()["visible"]
    p.mutate("DELETE", path, 204)
    assert [obj["id"] for obj in p.get("/scene-objects").json()] == [model.json()["id"]]
    assert p.get().json()["bbox"] == bounds
    assets = editor.request("GET", "/api/v1/library", auth=False).json()
    assert {asset["id"] for asset in assets} == {first["id"], second["id"]}


def test_skybox_rejects_bad_formats_references_hierarchy_and_stale_writes(editor):
    asset = upload(editor, _png(), "png")
    square = upload(editor, _png(16, 16), "png")
    model_asset = upload(editor)
    p, other = editor.project(), editor.project()
    before = p.get().headers["etag"]
    for asset_id, expected in [(model_asset["id"], 422), (square["id"], 422), ("missing", 404)]:
        p.mutate(
            "POST", "/scene-objects", expected, json={"skybox": True, "library_asset_id": asset_id}
        )
    p.mutate(
        "POST",
        "/scene-objects",
        404,
        json={
            "skybox": True,
            "library_asset_id": asset["id"],
            # File IDs are asset-local; uploads normally share the same primary ID.
            "library_asset_file_id": "unknown-file-in-this-asset",
        },
    )
    p.mutate("POST", "/scene-objects", 422, json={"library_asset_id": asset["id"]})
    assert p.get().headers["etag"] == before
    request = {"skybox": True, "library_asset_id": asset["id"]}
    skybox = p.mutate("POST", "/scene-objects", 201, json=request).json()
    path = f"/scene-objects/{skybox['id']}"
    assert p.get().json()["bbox"] is None
    etag = p.get().headers["etag"]
    p.mutate("POST", "/scene-objects", 409, json=request)
    p.mutate("PATCH", path, 422, json={"position": [1, 2, 3]})
    p.mutate("PATCH", path, 422, json={"library_asset_id": square["id"]})
    p.mutate(
        "POST",
        "/scene-objects",
        422,
        json={"primitive": '{"type":"cube"}', "parent_id": skybox["id"]},
    )
    other.mutate("PATCH", path, 404, json={"library_asset_id": asset["id"]})
    editor.request(
        "PATCH", p.path + path, 409, headers={"If-Match": before}, json={"visible": False}
    )
    assert p.get().headers["etag"] == etag
    assert p.get("/scene-objects").json()[0]["library_asset_id"] == asset["id"]
    editor.request("DELETE", f"/api/v1/library/{asset['id']}", 204)
    assert p.get("/scene-objects").json() == []
