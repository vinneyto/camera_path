"""Private Library originals submitted with exact comment messages over loopback HTTP."""

import os
import sqlite3
import subprocess
from base64 import b64encode
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from uuid import uuid4

import test_approved_local_agent
import test_comment_annotations
from test_approved_local_agent import as_key
from test_comment_annotations import LIBRARY, SIGNATURE, png
from test_comment_threads import CREATE, PINS, note, pin_thread
from test_marker_conversions import CONVERT, conversion

capture = test_comment_annotations.capture
provision = test_approved_local_agent.provision
PDF = b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n"


def upload(filename, raw):
    return {"filename": filename, "content_base64": b64encode(raw).decode()}


def test_reviewable_apply_keeps_originals_and_screenshot_on_exact_message(editor, capture):
    project = editor.project()
    screenshot, annotation = capture
    raster = png(12, 14)
    root = project.mutate(
        "POST",
        CREATE,
        201,
        json=note(
            "Review with source material",
            position=[0, 0, 0],
            annotation=annotation,
            file_attachments=[upload("reference.png", raster), upload("plan.pdf", PDF)],
        ),
    ).json()
    pin_id = root["pin"]["id"]
    thread = pin_thread(pin_id)
    draft_path = thread + "/scene-diff"
    exact_thread = project.get(thread).json()
    image, pdf = root["message"]["file_attachments"]
    image_url = root["message"]["annotation"]["image_url"]
    media = {
        image["download_url"]: raster,
        pdf["download_url"]: PDF,
        image_url: screenshot,
        image["thumbnail_url"]: editor.request("GET", image["thumbnail_url"]).content,
    }
    assert media[image["thumbnail_url"]].startswith(SIGNATURE)
    model = str(uuid4())
    draft = editor.request(
        "PUT",
        project.path + draft_path,
        json={
            "revision": 0,
            "operations": [
                {
                    "op": "create_model",
                    "object_id": model,
                    "data": {"name": "Proposed cube", "primitive": {"type": "cube"}},
                }
            ],
        },
    ).json()
    apply = {"revision": draft["revision"]}
    reviewed = project.get().headers["etag"]
    applied = project.mutate("POST", draft_path + "/apply", json=apply).json()
    editor.stop()
    editor.start()
    assert project.get(draft_path).json()["receipt"] == applied
    assert (
        editor.request(
            "POST", project.path + draft_path + "/apply", headers={"If-Match": reviewed}, json=apply
        ).json()
        == applied
    )
    assert project.get(PINS).json() == []
    assert project.get(thread).json() == exact_thread
    for path, raw in media.items():
        assert editor.request("GET", path).content == raw
        editor.request("GET", path, 401, auth=False)
    old_path = project.path + thread + "/commits"
    editor.request("GET", old_path, 404)
    editor.request("POST", old_path, 404, json={})
    editor.request("POST", f"{old_path}/{uuid4()}/restore", 404, json={})


def test_originals_on_exact_messages_and_private_library(editor, capture, provision):
    project = editor.project()
    root = project.mutate(
        "POST",
        CREATE,
        201,
        json=note("Read this PDF", position=[0, 0, 0], file_attachments=[upload("Plan.pdf", PDF)]),
    ).json()
    thread = pin_thread(root["pin"]["id"])
    (pdf,) = root["message"]["file_attachments"]
    assert root["message"]["annotation"] is None and root["message"]["attachments"] == []
    assert (pdf["filename"], pdf["media_type"], pdf["size_bytes"], pdf["thumbnail_url"]) == (
        "Plan.pdf",
        "application/pdf",
        len(PDF),
        None,
    )
    screenshot, replay = capture
    raster = png(12, 14)
    data = note(
        "Compare the image and marks",
        attachments=[replay],
        file_attachments=[
            upload("reference ü.png", raster),
            upload("second.pdf", PDF),
        ],
    )
    tag = project.get().headers["etag"]
    path = project.path + thread

    def append():
        return editor.request("POST", path, 201, headers={"If-Match": tag}, json=data)

    with ThreadPoolExecutor(max_workers=2) as pool:
        a, b = [f.result() for f in (pool.submit(append), pool.submit(append))]
    assert a.json() == b.json() and a.headers["etag"] == b.headers["etag"]
    reply = a.json()["message"]
    image, second = reply["file_attachments"]
    assert [image["filename"], second["filename"]] == ["reference ü.png", "second.pdf"]
    (drawn,) = reply["attachments"]
    assert drawn["strokes"] == replay["strokes"]
    assert drawn["library_asset_id"] not in {x["library_asset_id"] for x in (pdf, image, second)}
    # The receipt binds file content, names and order as well as text and screenshot.
    for changed in (
        [upload("other.png", raster), data["file_attachments"][1]],
        list(reversed(data["file_attachments"])),
        [upload("reference ü.png", png(13, 14)), data["file_attachments"][1]],
    ):
        editor.request(
            "POST", path, 409, headers={"If-Match": tag}, json={**data, "file_attachments": changed}
        )
    assert project.get("/scene-objects").json() == []
    assert editor.request("GET", "/api/v1/jobs", auth=False).json() == []
    editor.stop()
    editor.start()
    key = provision(approved=False)
    messages = [root["message"], reply]
    assert as_key(editor, key, "GET", path).json()["messages"] == messages
    assert project.get(thread).json()["messages"] == messages
    editor.request("GET", path, 401, auth=False)
    assert as_key(editor, key, "GET", drawn["image_url"]).content == screenshot
    editor.request("GET", drawn["image_url"], 401, auth=False)
    public_assets = editor.request("GET", LIBRARY, auth=False).json()
    private_assets = editor.request("GET", LIBRARY).json()
    assert len(private_assets) == 4 and public_assets == []
    for file, raw in ((pdf, PDF), (image, raster), (second, PDF)):
        asset_id, file_id = file["library_asset_id"], file["library_file_id"]
        asset_path = f"{LIBRARY}/{asset_id}"
        asset = editor.request("GET", asset_path).json()
        assert asset["id"] == asset_id and asset["name"] == file["filename"]
        assert asset["download_url"] == asset["files"][0]["download_url"] == file["download_url"]
        assert asset["primary_file_id"] == asset["files"][0]["id"] == file_id
        assert asset["thumbnail_url"] == file["thumbnail_url"]
        for response in (
            as_key(editor, key, "GET", file["download_url"]),
            editor.request("GET", file["download_url"]),
        ):
            assert response.content == raw
            assert response.headers["content-type"] == "application/octet-stream"
            assert response.headers["cache-control"] == "private, no-store"
            assert response.headers["x-content-type-options"] == "nosniff"
            assert response.headers["content-disposition"].startswith("attachment;")
        editor.request("GET", file["download_url"], 401, auth=False)
        for alternative in (
            asset_path,
            asset_path + "/content",
            asset_path + "/thumbnail",
            f"{asset_path}/files/{file_id}/content",
        ):
            editor.request("GET", alternative, 404, auth=False)
        as_key(editor, key, "GET", f"{asset_path}/files/wrong/original", 404)
        editor.request("GET", file["download_url"] + "?thumbnail=true", 404 if raw == PDF else 200)
    assert editor.request("GET", image["thumbnail_url"]).content.startswith(SIGNATURE)
    assert as_key(editor, key, "GET", image["thumbnail_url"]).content.startswith(SIGNATURE)
    editor.request("GET", image["thumbnail_url"], 401, auth=False)
    if os.environ.get("CP_TEST_COOKIE_PROXY") == "1":
        subprocess.run(
            ["npm", "test", "--", "apps/host/src/server/comment-files.integration.test.ts"],
            cwd=Path(__file__).resolve().parents[2] / "frontend",
            check=True,
            timeout=120,
            env={
                **os.environ,
                "CP_TEST_COMMENT_FILE_BACKEND": editor.url,
                "CP_TEST_COMMENT_FILE_TOKEN": editor.token,
                "CP_TEST_COMMENT_FILE_PATH": pdf["download_url"],
                "CP_TEST_COMMENT_THUMBNAIL_PATH": image["thumbnail_url"],
                "CP_TEST_COMMENT_THREAD_PATH": path,
            },
        )
    generic_key = editor.request(
        "POST",
        "/api/v1/auth/api-keys",
        201,
        json={"name": "unapproved", "role": "agent"},
    ).json()["api_key"]
    as_key(editor, {"Authorization": f"Bearer {generic_key}"}, "GET", image["download_url"], 401)
    editor.request(
        "POST",
        LIBRARY + "/uploads",
        422,
        json={"name": "Not public", "size_bytes": len(PDF), "format": "pdf"},
    )
    assert project.get(PINS).json() == [root["pin"]]


def test_bad_attachment_rejects_entire_body_without_changing_revision(editor, capture):
    project = editor.project()
    before = project.get().headers["etag"]
    good = upload("okay.pdf", PDF)
    payload = note("Keep the draft", position=[1, 2, 3], attachments=[capture[1]])
    invalid = [
        [good, upload("active.svg", b"<svg/>")],
        [good, upload("disguise.pdf", png(12, 14))],
        [good, upload("disguise.png", PDF)],
        [good, upload("truncated.png", SIGNATURE)],
        [good, upload("truncated.pdf", b"%PDF-1.7\n")],
        [good, upload("bad\r\nname.pdf", PDF)],
        [good, upload("../bad.pdf", PDF)],
        [good, {**good, "content_base64": "not base64"}],
        [good] * 5,
        [upload("too big.pdf", PDF + b" " * (8 * 1024**2))],
        [upload("valid.pdf", PDF.removesuffix(b"%%EOF\n") + b" " * (7 * 1024**2) + b"%%EOF\n")] * 2,
    ]
    for files in invalid:
        rejected = project.mutate("POST", CREATE, 422, json={**payload, "file_attachments": files})
        assert rejected.json()["code"] in {"validation_error", "invalid_comment_file"}
    project.mutate("POST", CREATE, 422, json={**payload, "text": " ", "file_attachments": [good]})
    # Force an originals write failure after staging the optional screenshot.
    blocked = editor.directory / "library/_comment_annotations/originals"
    blocked.parent.mkdir(parents=True, exist_ok=True)
    blocked.write_bytes(b"not a destination directory")
    failure = project.mutate("POST", CREATE, 502, json={**payload, "file_attachments": [good]})
    assert failure.json()["code"] == "storage_unavailable"
    blocked.unlink()
    assert project.get(PINS).json() == [] and project.get().headers["etag"] == before
    assert editor.request("GET", LIBRARY).json() == []
    assert not list((editor.directory / "library").rglob("*.pdf"))
    assert not list((editor.directory / "library").rglob("*.png"))
    added = project.mutate("POST", CREATE, 201, json={**payload, "file_attachments": [good]}).json()
    assert added["message"]["file_attachments"][0]["filename"] == "okay.pdf"


def test_archive_edit_delete_and_sql_failure_keep_original_ownership(editor):
    project = editor.project()
    root = project.mutate("POST", CREATE, 201, json=note("Root", position=[0, 0, 0])).json()
    pin = root["pin"]["id"]
    thread = pin_thread(pin)
    data = note("Private reply", file_attachments=[upload("retry.pdf", PDF)])
    tag = project.get().headers["etag"]
    db_path = editor.directory / "db.sqlite3"
    with closing(sqlite3.connect(db_path)) as db:
        db.execute("""CREATE TRIGGER reject_attachment BEFORE INSERT ON comment_file_originals
                   BEGIN SELECT RAISE(ABORT, 'fixture publication failure'); END""")
    project.mutate("POST", thread, 500, json=data)
    assert project.get().headers["etag"] == tag
    assert project.get(thread).json()["messages"] == [root["message"]]
    assert editor.request("GET", LIBRARY).json() == []
    assert not list((editor.directory / "library").rglob("*.pdf"))
    with closing(sqlite3.connect(db_path)) as db:
        db.execute("DROP TRIGGER reject_attachment")
    message = project.mutate("POST", thread, 201, json=data).json()["message"]
    (original,) = message["file_attachments"]
    path = f"{thread}/messages/{message['id']}"
    edited = project.mutate("PATCH", path, json={"text": "Edited"}).json()["message"]
    assert edited["file_attachments"] == [original]
    with closing(sqlite3.connect(db_path)) as db:
        assert db.execute("SELECT message_id, COUNT(*) FROM comment_file_originals").fetchall() == [
            (message["id"], 1),
        ]
    project.mutate("POST", CONVERT, json=conversion(pin, lift=0.5))
    editor.request("GET", project.path + thread, 404)
    assert editor.request("GET", original["download_url"]).content == PDF
    project.mutate("POST", CONVERT, json=conversion(pin))
    assert project.get(thread).json()["messages"][-1] == edited
    project.mutate("DELETE", path, 204)
    editor.request("GET", original["download_url"], 404)
    editor.request("POST", project.path + thread, 404, headers={"If-Match": tag}, json=data)
    assert project.get(thread).json()["messages"] == [root["message"]]
    fresh = project.mutate(
        "POST",
        thread,
        201,
        json=note(
            "Persist",
            file_attachments=[
                upload("survivor.pdf", PDF),
            ],
        ),
    ).json()["message"]["file_attachments"][0]
    project.mutate("DELETE", f"{PINS}/{pin}", 204)
    assert editor.request("GET", fresh["download_url"]).content == PDF
    project.mutate("DELETE", expected=204)
    editor.request("GET", fresh["download_url"], 404)


def test_timeline_time_migration_preserves_screenshot_and_original_revocation(editor, capture):
    project = editor.project()
    screenshot, annotation = capture
    root = project.mutate(
        "POST",
        CREATE,
        201,
        json=note(
            "Timed screenshot",
            position=[0, 0, 0],
            elapsed_seconds=12.3,
            annotation=annotation,
        ),
    ).json()
    image_url = root["message"]["annotation"]["image_url"]
    thread = pin_thread(root["pin"]["id"])
    reply = project.mutate(
        "POST", thread, 201, json=note("Original", file_attachments=[upload("plan.pdf", PDF)])
    ).json()["message"]
    original_url = reply["file_attachments"][0]["download_url"]
    editor.stop()
    subprocess.run(
        [*editor.bootstrap[:-2], "downgrade", "20261228_0084_project_timeline"],
        cwd=editor.directory,
        env=editor.env,
        check=True,
        stdout=editor.log,
        stderr=editor.log,
        timeout=30,
    )
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db:
        assert db.execute(
            "SELECT name FROM sqlite_master WHERE name='revoke_originals_on_comment_message_delete'"
        ).fetchone()
        assert "elapsed_seconds" not in {
            row[1] for row in db.execute("PRAGMA table_info(comment_pins)")
        }
    subprocess.run(
        editor.bootstrap,
        cwd=editor.directory,
        env=editor.env,
        check=True,
        stdout=editor.log,
        stderr=editor.log,
        timeout=30,
    )
    editor.start()
    pin_url = f"{PINS}/{root['pin']['id']}"
    assert "elapsed_seconds" not in project.get(pin_url + "/thread").json()["pin"]
    assert editor.request("GET", image_url).content == screenshot
    assert editor.request("GET", original_url).content == PDF
    project.mutate("DELETE", f"{thread}/messages/{reply['id']}", 204)
    editor.request("GET", original_url, 404)
