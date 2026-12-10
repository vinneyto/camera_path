import struct
import zlib

from test_api_keys import issue
from test_library import upload


def png(color):
    def chunk(name, data):
        return (
            struct.pack(">I", len(data)) + name + data + struct.pack(">I", zlib.crc32(name + data))
        )

    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", 2, 2, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress((b"\x00" + bytes(color) * 2) * 2))
        + chunk(b"IEND", b"")
    )


def test_attach_replace_and_remove_a_public_project_cover(editor):
    b = editor
    project = b.project("With cover")
    other = b.project("Without a cover")
    cover_path = project.path + "/cover"
    assert project.get().json()["cover_version"] is None
    assert other.get().json()["cover_version"] is None
    image = upload(b, png((255, 0, 0)), "png")
    second = upload(b, png((0, 0, 255)), "png")
    model = upload(b)
    b.request("PUT", cover_path, 401, auth=False, json={"asset_id": image["id"]})
    project.mutate("PUT", "/cover", 422, json={"asset_id": model["id"]})
    _, agent = issue(b, "agent")
    attached = b.request(
        "PUT",
        cover_path,
        auth=False,
        headers={**agent, "If-Match": project.get().headers["etag"]},
        json={"asset_id": image["id"]},
    ).json()
    first_url = f"{cover_path}/{attached['cover_version']}"
    public = b.request("GET", first_url, auth=False)
    assert public.headers["content-type"] == "image/jpeg"
    assert public.content.startswith(b"\xff\xd8\xff")
    assert public.headers["cache-control"] == "no-store"
    b.request("GET", f"{other.path}/cover/{attached['cover_version']}", 404, auth=False)

    b.request("DELETE", f"/api/v1/library/{image['id']}", 204)
    assert b.request("GET", first_url, auth=False).content == public.content
    b.stop()
    b.start()
    assert b.request("GET", first_url, auth=False).content == public.content
    assert project.get().json()["cover_version"] == attached["cover_version"]
    replaced = project.mutate("PUT", "/cover", json={"asset_id": second["id"]}).json()
    replacement_url = f"{cover_path}/{replaced['cover_version']}"
    assert replacement_url != first_url
    b.request("GET", first_url, 404, auth=False)
    assert b.request("GET", replacement_url, auth=False).content != public.content
    assert project.mutate("PUT", "/cover", json={"asset_id": None}).json()["cover_version"] is None
    b.request("GET", replacement_url, 404, auth=False)
    assert other.get().json()["cover_version"] is None
