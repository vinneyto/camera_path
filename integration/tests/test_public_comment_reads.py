"""Public project comment reads on real, disposable loopback HTTP."""

from uuid import uuid4

import test_approved_local_agent
import test_comment_annotations
from test_approved_local_agent import as_key
from test_comment_annotations import png
from test_comment_files import PDF
from test_comment_files import upload as attachment
from test_comment_threads import CREATE, PINS, note, pin_thread
from test_library import upload
from test_marker_conversions import CONVERT, conversion

capture = test_comment_annotations.capture
provision = test_approved_local_agent.provision


def test_public_thread_and_message_media(editor, capture, provision):
    p, other = editor.project(), editor.project("Other")
    screenshot, replay = capture
    raster = png(12, 14)
    root = p.mutate("POST", CREATE, 201, json=note("Original", position=[0, 0, 0])).json()
    pin = root["pin"]["id"]
    thread = pin_thread(pin)
    public = p.path + f"{PINS}/{pin}/public-thread"
    editor_reply = p.mutate(
        "POST",
        thread,
        201,
        json=note(
            "Editor reply",
            annotation=replay,
            file_attachments=[
                attachment("Raster.png", raster),
                attachment("Plan.pdf", PDF),
            ],
        ),
    ).json()["message"]
    key = provision(approved=False)
    as_key(
        editor,
        key,
        "PUT",
        p.path + thread + "/workflow",
        etag=p.get().headers["etag"],
        json={"status": "done", "solution": "Agent solution"},
    )
    exact = p.get(thread).json()
    neighbor = p.mutate("POST", CREATE, 201, json=note("Other thread", position=[1, 0, 0])).json()
    read = editor.request("GET", public, auth=False)
    assert read.headers["cache-control"] == "private, no-store"
    shown = read.json()
    assert shown["pin"] == exact["pin"]
    assert [m["text"] for m in shown["messages"]] == ["Original", "Editor reply", "Agent solution"]
    assert shown["messages"][-1]["author_kind"] == "local_agent"
    assert shown["messages"][-1]["is_solution"] is True
    assert all("author_id" not in m and "scene_view" not in m for m in shown["messages"])
    message = shown["messages"][1]
    image = message["attachments"][0]
    assert set(image) == {"kind", "image_url", "thumbnail_url"}
    image_file, pdf = message["file_attachments"]
    assert [image_file["filename"], pdf["filename"]] == ["Raster.png", "Plan.pdf"]
    public_urls = [
        image["image_url"],
        image["thumbnail_url"],
        image_file["download_url"],
        image_file["thumbnail_url"],
        pdf["download_url"],
    ]
    original_urls = [
        editor_reply["annotation"]["image_url"],
        editor_reply["annotation"]["thumbnail_url"],
        *[editor_reply["file_attachments"][0][k] for k in ("download_url", "thumbnail_url")],
        editor_reply["file_attachments"][1]["download_url"],
    ]
    for url, legacy, raw in zip(
        public_urls, original_urls, [screenshot, None, raster, None, PDF], strict=True
    ):
        hit = editor.request("GET", url, auth=False)
        assert hit.content == editor.request("GET", legacy).content
        if raw is not None:
            assert hit.content == raw
        assert hit.headers["cache-control"] == "private, no-store"
        assert hit.headers["x-content-type-options"] == "nosniff"
        editor.request("GET", legacy, 401, auth=False)
        editor.request("GET", url.replace(p.id, other.id), 404, auth=False)
        editor.request(
            "GET", url.replace(f"/{pin}/", f"/{neighbor['pin']['id']}/"), 404, auth=False
        )
        editor.request("GET", url.replace(f"/{message['id']}/", f"/{pin}/"), 404, auth=False)
    assert (
        editor.request("GET", pdf["download_url"], auth=False)
        .headers["content-disposition"]
        .startswith("attachment;")
    )
    assert editor.request("GET", "/api/v1/library", auth=False).json() == []
    editor.request("GET", public.replace(p.id, other.id), 404, auth=False)

    scene = p.get("/scene-objects")
    tag = p.get().headers["etag"]
    for method, suffix, body in [
        ("POST", CREATE, note("No create", position=[0, 0, 0])),
        ("POST", thread, note("No reply")),
        ("PATCH", thread + f"/messages/{message['id']}", {"text": "No edit"}),
        ("DELETE", thread + f"/messages/{message['id']}", None),
        ("DELETE", f"{PINS}/{pin}", None),
        ("POST", thread + f"/messages/{message['id']}/annotation", replay),
        ("PUT", thread + "/scene-diff", {"revision": 0, "operations": []}),
        ("POST", thread + "/scene-diff/apply", {"revision": 1}),
    ]:
        editor.request(
            method,
            p.path + suffix,
            401,
            auth=False,
            headers={"If-Match": tag},
            **({} if body is None else {"json": body}),
        )
    editor.request(
        "POST",
        "/api/v1/library/uploads",
        401,
        auth=False,
        json={"name": "No upload", "format": "ply", "size_bytes": 4},
    )
    assert p.get(thread).json() == exact
    after = p.get("/scene-objects")
    assert after.content == scene.content and after.headers["etag"] == scene.headers["etag"] == tag

    p.mutate("POST", CONVERT, json=conversion(pin, lift=0.75))
    for url in [public, *public_urls]:
        editor.request("GET", url, 404, auth=False)
    p.mutate("POST", CONVERT, json=conversion(pin))
    assert editor.request("GET", public, auth=False).json() == shown
    p.mutate("PATCH", thread + f"/messages/{message['id']}", json={"text": "Still editable"})
    assert (
        editor.request("GET", public, auth=False).json()["messages"][1]["text"] == "Still editable"
    )
    p.mutate("DELETE", thread + f"/messages/{message['id']}", 204)
    for url in public_urls:
        editor.request("GET", url, 404, auth=False)
    p.mutate("DELETE", f"{PINS}/{pin}", 204)
    editor.request("GET", public, 404, auth=False)


def test_public_preview_only_serves_current_typed_dependencies(editor):
    p, other = editor.project(), editor.project("Other")
    asset, unrelated = upload(editor), upload(editor)
    root = p.mutate(
        "POST",
        CREATE,
        201,
        json=note(
            "Preview",
            position=[0, 0, 0],
            file_attachments=[attachment("Not a panorama.png", png(12, 14))],
        ),
    ).json()
    pin = root["pin"]["id"]
    thread = pin_thread(pin)
    neighbor = p.mutate("POST", CREATE, 201, json=note("Unrelated pin", position=[1, 0, 0])).json()
    private_file = root["message"]["file_attachments"][0]
    model = {
        "op": "create_model",
        "object_id": str(uuid4()),
        "data": {"name": "Preview", "asset": {"asset_id": asset["id"], "file_id": "main"}},
    }
    bad = {
        "op": "set_skybox",
        "object_id": str(uuid4()),
        "asset": {"asset_id": private_file["library_asset_id"], "file_id": "main"},
    }
    draft_path = p.path + thread + "/scene-diff"
    editor.request("PUT", draft_path, json={"revision": 0, "operations": [model, bad]})
    base = p.get("/scene-objects")
    discovery = p.path + "/public-comment-scene-diffs"
    response = editor.request("GET", discovery, auth=False)
    assert response.headers["cache-control"] == "private, no-store"
    observed = response.json()
    assert observed["scene_revision"] == int(base.headers["etag"].strip('"'))
    assert [proposal["pin_id"] for proposal in observed["proposals"]] == [pin]
    assert [op["op"] for op in observed["proposals"][0]["operations"]] == [
        "create_model",
        "set_skybox",
    ]
    [dependency] = observed["preview_assets"]
    assert set(dependency) == {"asset_id", "file_id", "format", "size_bytes", "download_url"}
    url = dependency["download_url"]
    assert dependency["asset_id"] == asset["id"] and dependency["file_id"] == "main"
    assert (
        editor.request("GET", url, auth=False).content
        == editor.request("GET", asset["download_url"]).content
    )
    for denied in [
        url.replace(p.id, other.id),
        url.replace(f"/{pin}/", f"/{neighbor['pin']['id']}/"),
        url.replace(asset["id"], unrelated["id"]),
        url.replace(asset["id"], private_file["library_asset_id"]),
        url.replace("/main", "/missing"),
    ]:
        editor.request("GET", denied, 404, auth=False)
    assert (
        editor.request("GET", other.path + "/public-comment-scene-diffs", auth=False).json()[
            "proposals"
        ]
        == []
    )
    assert p.get("/scene-objects").content == base.content
    assert p.get("/scene-objects").headers["etag"] == base.headers["etag"]

    editor.request("PUT", draft_path, json={"revision": 1, "operations": [model]})
    editor.request("GET", url, 404, auth=False)
    [replacement] = editor.request("GET", discovery, auth=False).json()["preview_assets"]
    assert replacement["download_url"] != url
    editor.request("GET", replacement["download_url"], auth=False)
    p.mutate("POST", CONVERT, json=conversion(pin, lift=0.75))
    editor.request("GET", replacement["download_url"], 404, auth=False)
    assert editor.request("GET", discovery, auth=False).json()["proposals"] == []
    p.mutate("POST", CONVERT, json=conversion(pin))
    p.mutate("POST", thread + "/scene-diff/apply", json={"revision": 2})
    editor.request("GET", replacement["download_url"], 404, auth=False)
    assert editor.request("GET", discovery, auth=False).json()["preview_assets"] == []
