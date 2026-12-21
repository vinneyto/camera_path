"""Reviewable per-pin proposals against a disposable migrated HTTP server."""

from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import test_approved_local_agent
import test_comment_annotations
from test_api_keys import issue
from test_approved_local_agent import as_key
from test_cli_inference import pair
from test_comment_threads import CREATE, PINS, note, pin_thread

provision = test_approved_local_agent.provision
capture = test_comment_annotations.capture


def add_model(object_id):
    return {
        "op": "create_model",
        "object_id": object_id,
        "data": {"name": "Proposed cube", "primitive": {"type": "cube"}},
    }


def test_scene_diff_replaces_without_writing_canonical_scene(editor, provision, capture):
    p = editor.project()
    png, annotation = capture
    first = p.mutate(
        "POST", CREATE, 201, json=note("Review", position=[1, 0, 0], annotation=annotation)
    ).json()
    other = p.mutate("POST", CREATE, 201, json=note("Separate", position=[2, 0, 0])).json()
    thread = pin_thread(first["pin"]["id"])
    diff = thread + "/scene-diff"
    other_diff = pin_thread(other["pin"]["id"]) + "/scene-diff"
    path = p.path + diff
    key = provision(approved=False)
    before = p.get("/scene-objects")
    none = {"state": "none", "revision": 0, "operations": [], "receipt": None}
    assert p.get(diff).json() == p.get(other_diff).json() == none
    editor.request("GET", path, 401, auth=False)
    editor.request("GET", editor.project().path + diff, 404)

    box, temp = str(uuid4()), str(uuid4())
    create = add_model(box)
    remove_temp = {"op": "delete_model", "object_id": temp}
    changes = {"op": "update_model", "object_id": box, "changes": {"position": [2, 0, 0]}}
    one = as_key(editor, key, "PUT", path, json={"revision": 0, "operations": [create]})
    assert one.json()["revision"] == 1 and one.json()["state"] == "draft"
    assert one.headers["cache-control"] == "private, no-store"
    two = as_key(
        editor,
        key,
        "PUT",
        path,
        json={
            "revision": 1,
            "operations": [create, changes, add_model(temp), remove_temp],
        },
    )
    assert two.json()["revision"] == 2
    as_key(editor, key, "PUT", path, 409, json={"revision": 1, "operations": [create]})
    assert p.get(diff).json() == two.json()
    assert p.get(other_diff).json() == none
    assert p.get("/scene-objects").content == before.content
    assert p.get("/scene-objects").headers["etag"] == before.headers["etag"]

    p.mutate("PUT", thread + "/workflow", json={"status": "done", "solution": "Ready for review"})
    history = p.get(thread).json()
    assert p.get(diff).json() == two.json()
    assert p.get("/scene-objects").content == before.content
    tag = p.get("/scene-objects").headers["etag"]
    apply = path + "/apply"
    editor.request("POST", apply, 428, json={"revision": 2})
    editor.request(
        "POST", apply, 409, headers={"If-Match": before.headers["etag"]}, json={"revision": 2}
    )
    editor.request("POST", apply, 409, headers={"If-Match": tag}, json={"revision": 1})
    for bearer in ({}, key, issue(editor, "agent")[1], issue(editor, "worker")[1], pair(editor)):
        as_key(editor, bearer, "POST", apply, 401, etag=tag, json={"revision": 2})
    as_key(editor, provision(approved=True), "POST", apply, 401, etag=tag, json={"revision": 2})
    assert p.get(diff).json() == two.json()
    assert p.get("/scene-objects").content == before.content

    def send():
        return editor.request("POST", apply, headers={"If-Match": tag}, json={"revision": 2})

    with ThreadPoolExecutor(max_workers=2) as pool:
        a, b = [future.result() for future in [pool.submit(send), pool.submit(send)]]
    assert a.json() == b.json()
    assert int(a.headers["etag"].strip('"')) == int(tag.strip('"')) + 1
    assert a.headers["etag"] == b.headers["etag"] == p.get("/scene-objects").headers["etag"]
    assert p.get(diff).json()["receipt"] == a.json()
    assert p.get(diff).json()["state"] == "applied"
    editor.request("PUT", path, 409, json={"revision": 2, "operations": [create]})
    (saved,) = p.get("/scene-objects").json()
    assert saved["id"] == box and saved["position"] == [2, 0, 0]
    assert p.get().json()["bbox"] == {"min": [1.5, -0.5, -0.5], "max": [2.5, 0.5, 0.5]}
    assert p.get(thread).json() == history
    assert p.get(other_diff).json() == none
    assert p.get(PINS).json() == [other["pin"]]
    assert editor.request("GET", first["message"]["annotation"]["image_url"]).content == png
    editor.stop()
    editor.start()
    assert send().json() == a.json()
    assert p.get(thread).json() == history


def test_scene_diff_late_reference_failure_rolls_back_scene_and_draft(editor):
    p = editor.project()
    root = p.mutate("POST", CREATE, 201, json=note("Review", position=[0, 0, 0])).json()
    diff = pin_thread(root["pin"]["id"]) + "/scene-diff"
    missing = {"op": "delete_model", "object_id": str(uuid4())}
    data = {"revision": 0, "operations": [add_model(str(uuid4())), missing]}
    draft = editor.request("PUT", p.path + diff, json=data).json()
    before = p.get("/scene-objects")
    p.mutate("POST", diff + "/apply", 409, json={"revision": draft["revision"]})
    after = p.get("/scene-objects")
    assert before.content == after.content and before.headers["etag"] == after.headers["etag"]
    assert p.get(diff).json() == draft
    assert p.get().json()["bbox"] is None
