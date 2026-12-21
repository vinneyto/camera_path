"""Private composite, replay data and failure atomicity over real loopback HTTP."""

import base64
import sqlite3
import struct
import time
import zlib
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from copy import deepcopy
from uuid import uuid4

import pytest
from test_comment_threads import CREATE, PINS, comment_counts, note, pin_thread

SIGNATURE = b"\x89PNG\r\n\x1a\n"
LIBRARY = "/api/v1/library"


def png(width, height, color=b"\x00\x40\x80"):
    def chunk(kind, data):
        return (
            struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
        )

    return SIGNATURE + b"".join(
        (
            chunk(b"IHDR", struct.pack(">2I5B", width, height, 8, 2, 0, 0, 0)),
            chunk(b"IDAT", zlib.compress((b"\0" + color * width) * height)),
            chunk(b"IEND", b""),
        )
    )


@pytest.fixture
def capture():
    raw = png(640, 480)
    annotation = {
        "version": 1,
        "css_width": 320.25,
        "css_height": 240,
        "raster_width": 640,
        "raster_height": 480,
        "view_matrix": [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -2, 1, -3, 1],
        "projection_matrix": [1, 0, 0, 0, 0, 2, 0, 0, 0.1, 0, -1.02, -1, 0, 0, -0.02, 0],
        "ndc_depth": "minus_one_to_one",
        "strokes": [
            {"color": "#FF3300", "width_css_px": 3, "points": [[0.10, 0.2], [0.8, 0.9]]},
            {"color": "#0080ff", "width_css_px": 2.5, "points": [[0.7, 0.3]]},
        ],
    }
    return raw, {**annotation, "png_base64": base64.b64encode(raw).decode()}


def annotation_files(editor):
    return sorted((editor.directory / "library/_comment_annotations").glob("*.png"))


@pytest.mark.parametrize("clean", [False, True], ids=["marked", "clean"])
def test_create_append_reload_and_keep_private_library_scope(editor, capture, clean):
    raw, annotation = capture
    if clean:
        annotation = {**annotation, "strokes": []}
    replay = {k: v for k, v in annotation.items() if k != "png_base64"}
    project, other = editor.project(), editor.project()
    root_attempt = note("Public first note", position=[1, 2, 3], annotation=annotation)
    old_etag = project.get().headers["etag"]
    root = project.mutate("POST", CREATE, 201, json=root_attempt)
    pin = root.json()["pin"]["id"]
    thread = pin_thread(pin)
    original = root.json()["message"]["annotation"]
    assert root.headers["etag"] != old_etag
    assert original is not None
    assert root.json()["message"]["attachments"] == [{**original, "kind": "screenshot"}]
    assert {k: original[k] for k in replay} == replay
    assert "png_base64" not in original
    asset_id = original["library_asset_id"]
    assert len(annotation_files(editor)) == 2
    assert (
        editor.request(
            "POST", project.path + CREATE, 201, json=root_attempt, headers={"If-Match": old_etag}
        ).json()
        == root.json()
    )

    reply = note("Private annotation reply", attachments=[annotation])
    reply_response = project.mutate("POST", thread, 201, json=reply)
    reply_attachment = reply_response.json()["message"]["annotation"]
    assert reply_attachment["library_asset_id"] != asset_id
    assert reply_response.json()["message"]["attachments"] == [
        {**reply_attachment, "kind": "screenshot"}
    ]
    retry_with_legacy_alias = {**reply, "annotation": annotation}
    del retry_with_legacy_alias["attachments"]
    replayed = project.mutate("POST", thread, 201, json=retry_with_legacy_alias)
    assert replayed.json() == reply_response.json()
    assert replayed.headers["etag"] == reply_response.headers["etag"]
    assert reply_attachment["image_url"] != original["image_url"]
    assert len(annotation_files(editor)) == 4
    legacy = project.mutate("POST", thread, 201, json=note("Text only")).json()
    assert legacy["message"]["annotation"] is None
    assert legacy["message"]["attachments"] == []

    editor.stop()
    editor.start()
    after_restart = project.get(thread)
    assert after_restart.json()["messages"] == [
        root.json()["message"],
        reply_response.json()["message"],
        legacy["message"],
    ]
    retry = editor.request(
        "POST", project.path + CREATE, 201, json=root_attempt, headers={"If-Match": old_etag}
    )
    assert retry.json() == root.json()
    assert retry.headers["etag"] == after_restart.headers["etag"]
    image = editor.request("GET", original["image_url"])
    thumb = editor.request("GET", original["thumbnail_url"])
    assert image.content == raw
    assert image.headers["content-type"] == thumb.headers["content-type"] == "image/png"
    assert image.headers["cache-control"] == thumb.headers["cache-control"] == "private, no-store"
    assert thumb.content.startswith(SIGNATURE)
    assert struct.unpack_from(">2I", thumb.content, 16) == (480, 360)

    public_pins = editor.request("GET", project.path + PINS, auth=False).json()
    assert public_pins == [root.json()["pin"]]
    asset = editor.request("GET", f"{LIBRARY}/{asset_id}").json()
    assert asset["status"] == "ready" and asset["format"] == "png"
    assert asset["thumbnail_url"] == original["thumbnail_url"]
    assert asset["download_url"] == asset["files"][0]["download_url"] == original["image_url"]
    assert asset["size_bytes"] == len(raw)
    assert {x["id"] for x in editor.request("GET", LIBRARY).json()} == {
        asset_id,
        reply_attachment["library_asset_id"],
    }
    for role in (None, "agent", "worker"):
        headers = {}
        if role:
            key = editor.request(
                "POST", "/api/v1/auth/api-keys", 201, json={"name": role, "role": role}
            ).json()["api_key"]
            headers["Authorization"] = f"Bearer {key}"
        assert editor.request("GET", LIBRARY, auth=False, headers=headers).json() == []
        editor.request("GET", f"{LIBRARY}/{asset_id}", 404, auth=False, headers=headers)
        for path in (project.path + thread, original["image_url"], original["thumbnail_url"]):
            editor.request("GET", path, 401, auth=False, headers=headers)
        editor.request(
            "POST",
            project.path + CREATE,
            401,
            auth=False,
            headers={**headers, "If-Match": old_etag},
            json=root_attempt,
        )
    for auth in (False, True):
        for suffix in ("content", "files/main/content", "thumbnail"):
            editor.request("GET", f"{LIBRARY}/{asset_id}/{suffix}", 404, auth=auth)
    editor.request("GET", original["image_url"].replace(project.path, other.path), 404)
    editor.request(
        "GET", original["image_url"].replace(f"{PINS}/{pin}/", f"{PINS}/{uuid4()}/"), 404
    )
    editor.request("GET", original["image_url"].rsplit("/", 2)[0] + f"/{uuid4()}/annotation", 404)
    other.mutate("POST", thread, 404, json=note("Wrong project", annotation=annotation))
    other.mutate("PUT", "/cover", 404, json={"asset_id": asset_id})
    other.mutate("POST", "/scene-objects", 404, json={"library_asset_id": asset_id})
    editor.request("POST", f"{LIBRARY}/{asset_id}/complete", 404)
    editor.request("DELETE", f"{LIBRARY}/{asset_id}", 404)
    # The normal job source is public in this application, so never allow private input IDs.
    editor.request(
        "POST",
        "/api/v1/jobs",
        422,
        json={"type": "generation", "input": {"image_asset_id": asset_id}},
    )
    assert editor.llm.requests == []


def test_failed_and_stale_submissions_never_publish(editor, capture):
    _, annotation = capture
    project = editor.project()
    root = project.mutate("POST", CREATE, 201, json=note("Seed", position=[0, 0, 0]))
    thread = pin_thread(root.json()["pin"]["id"])
    initial = project.get(thread)
    etag = initial.headers["etag"]
    counts = comment_counts(editor)
    bad = [
        {**annotation, "png_base64": "not a PNG"},
        {**annotation, "raster_width": 639},
        {**annotation, "raster_width": 4096, "raster_height": 4096},
        {**annotation, "png_base64": base64.b64encode(b"not a PNG").decode()},
        {**annotation, "view_matrix": [0] * 15},
        {**annotation, "projection_matrix": ["NaN"] + [0] * 15},
        {**annotation, "strokes": [{"color": "#ffaa00", "width_css_px": 3, "points": [[1.1, 0]]}]},
        {"library_asset_id": str(uuid4())},
    ]
    for data in bad:
        project.mutate("POST", thread, 422, json=note("Invalid", annotation=data))
    project.mutate("POST", thread, 422, json=note("  ", annotation={**annotation, "strokes": []}))
    project.mutate("POST", thread, 422, json=note("Too many", attachments=[annotation, annotation]))
    project.mutate(
        "POST", thread, 422, json=note("Ambiguous", annotation=annotation, attachments=[annotation])
    )
    editor.request(
        "POST",
        project.path + thread,
        413,
        headers={"If-Match": etag, "Content-Type": "application/json"},
        content=(b" " * (1024**2) for _ in range(26)),
    )
    editor.request(
        "POST",
        project.path + thread,
        409,
        headers={"If-Match": '"0"'},
        json=note("Stale", annotation=annotation),
    )

    body = note("Failed storage should retain my draft", annotation=annotation)
    blocked = editor.directory / "library/_comment_annotations"
    blocked.write_bytes(b"blocks creation of destination directory")
    editor.request("POST", project.path + thread, 502, headers={"If-Match": etag}, json=body)
    blocked.unlink()
    assert project.get(thread).json() == initial.json()
    assert project.get().headers["etag"] == etag
    assert comment_counts(editor) == counts
    assert editor.request("GET", LIBRARY).json() == []
    assert annotation_files(editor) == []

    # Force a late DB error after both original and thumbnail have been staged.
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as conn, conn:
        conn.execute(
            "CREATE TRIGGER reject_annotation BEFORE INSERT ON comment_annotations "
            "BEGIN SELECT RAISE(ABORT, 'fixture rejected annotation'); END"
        )
    editor.request("POST", project.path + thread, 500, headers={"If-Match": etag}, json=body)
    assert project.get(thread).json() == initial.json()
    assert project.get().headers["etag"] == etag
    assert comment_counts(editor) == counts
    assert annotation_files(editor) == []
    assert editor.request("GET", LIBRARY).json() == []
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as conn, conn:
        conn.execute("DROP TRIGGER reject_annotation")
    assert body["text"] not in (editor.directory / "backend.log").read_text()

    def send():
        return editor.request(
            "POST", project.path + thread, 201, headers={"If-Match": etag}, json=body
        )

    with ThreadPoolExecutor(max_workers=2) as pool:
        a, b = [result.result() for result in (pool.submit(send), pool.submit(send))]
    assert a.json() == b.json()
    assert len(annotation_files(editor)) == 2
    assert len(editor.request("GET", LIBRARY).json()) == 1
    changed = deepcopy(body)
    changed["annotation"]["strokes"][0]["points"][0][0] = 0.4
    editor.request("POST", project.path + thread, 409, headers={"If-Match": etag}, json=changed)
    changed_image = png(640, 480, color=b"\xff\x00\x80")
    changed = {
        **body,
        "annotation": {**annotation, "png_base64": base64.b64encode(changed_image).decode()},
    }
    editor.request("POST", project.path + thread, 409, headers={"If-Match": etag}, json=changed)
    assert len(project.get(thread).json()["messages"]) == 2


def test_archive_restore_and_project_delete(editor, capture):
    _, annotation = capture
    project = editor.project()
    attempt = note("Annotated first note", position=[1, 2, 3], annotation=annotation)
    created = project.mutate("POST", CREATE, 201, json=attempt).json()
    pin = created["pin"]["id"]
    thread = pin_thread(pin)
    asset = created["message"]["annotation"]
    url = asset["image_url"]
    asset_path = f"{LIBRARY}/{asset['library_asset_id']}"
    convert = PINS + "/convert"
    project.mutate(
        "POST",
        convert,
        json={
            "client_conversion_id": str(uuid4()),
            "marker_id": pin,
            "destination": "anchor",
            "lift": 1,
        },
    )
    editor.request("GET", project.path + thread, 404)
    editor.request("GET", url)  # The private Library original outlives the active marker.
    project.mutate(
        "POST",
        convert,
        json={"client_conversion_id": str(uuid4()), "marker_id": pin, "destination": "comment"},
    )
    assert project.get(thread).json()["messages"] == [created["message"]]
    project.mutate("DELETE", f"{PINS}/{pin}", 204)
    editor.request("GET", project.path + thread, 404)
    editor.request("GET", asset_path)
    editor.request("GET", url)
    project.mutate("DELETE", expected=204)
    editor.request("GET", asset_path, 404)
    editor.request("GET", url, 404)
    editor.stop()
    editor.start()
    # The real backend lifespan starts the existing recovery pass asynchronously.
    deadline = time.monotonic() + 10
    while annotation_files(editor) and time.monotonic() < deadline:
        time.sleep(0.05)
    assert annotation_files(editor) == []
    editor.request("GET", asset_path, 404)
    assert editor.request("GET", LIBRARY).json() == []
