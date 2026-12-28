"""Reviewable per-pin proposals against a disposable migrated HTTP server."""

import json
import os
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from threading import Barrier
from uuid import uuid4

import test_approved_local_agent
import test_comment_annotations
from test_agent_cli import cli
from test_api_keys import issue
from test_approved_local_agent import as_key
from test_cli_inference import pair
from test_comment_threads import CREATE, PINS, note, pin_thread
from test_library import gaussian_ply, upload
from test_marker_conversions import CONVERT, conversion
from test_scene_skybox import _png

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

    key_path = editor.directory / "scene-diff-agent.key"
    with open(key_path, "x", opener=lambda p, flags: os.open(p, flags, 0o600)) as stream:
        stream.write(key["Authorization"].removeprefix("Bearer "))
    config = editor.directory / "scene-diff-agent.toml"
    config.write_text(f'api_url = "{editor.url}"\nkey_file = "{key_path}"\n')
    commands = cli(editor, config, "operations")
    assert commands.returncode == 0
    catalog = json.loads(commands.stdout)
    assert {name for name in catalog if "CommentSceneDiff" in name} == {
        "getCommentSceneDiff",
        "replaceCommentSceneDiff",
    }
    result = cli(
        editor, config, "getCommentSceneDiff", "--project-id", p.id, "--pin-id", first["pin"]["id"]
    )
    assert result.returncode == 0 and json.loads(result.stdout) == two.json()
    body = editor.directory / "scene-diff-request.json"
    body.write_text(json.dumps({"revision": 0, "operations": [add_model(str(uuid4()))]}))
    result = cli(
        editor,
        config,
        "replaceCommentSceneDiff",
        "--project-id",
        p.id,
        "--pin-id",
        other["pin"]["id"],
        "--json",
        str(body),
    )
    assert result.returncode == 0
    separate = json.loads(result.stdout)
    assert p.get(other_diff).json() == separate
    assert p.get("/scene-objects").headers["etag"] == before.headers["etag"]

    p.mutate("PUT", thread + "/workflow", json={"status": "done", "solution": "Ready for review"})
    history = p.get(thread).json()
    assert p.get(diff).json() == two.json()
    assert p.get("/scene-objects").content == before.content
    tag = p.get("/scene-objects").headers["etag"]
    apply = path + "/apply"
    editor.request("POST", apply, 428, json={"revision": 2})
    for bad_tag in (f"W/{tag}", f'"0{tag[1:]}', "*"):
        editor.request("POST", apply, 409, headers={"If-Match": bad_tag}, json={"revision": 2})
    editor.request(
        "POST", apply, 409, headers={"If-Match": before.headers["etag"]}, json={"revision": 2}
    )
    editor.request("POST", apply, 409, headers={"If-Match": tag}, json={"revision": 1})
    for bearer in ({}, issue(editor, "agent")[1], issue(editor, "worker")[1], pair(editor)):
        as_key(editor, bearer, "GET", path, 401)
        as_key(editor, bearer, "PUT", path, 401, json={"revision": 2, "operations": [create]})
        as_key(editor, bearer, "POST", apply, 401, etag=tag, json={"revision": 2})
    as_key(editor, key, "POST", apply, 401, etag=tag, json={"revision": 2})
    approved = provision(approved=True)
    as_key(editor, approved, "POST", apply, 401, etag=tag, json={"revision": 2})
    assert p.get(diff).json() == two.json()
    assert p.get("/scene-objects").content == before.content

    barrier = Barrier(2, timeout=5)

    def send(wait=False):
        if wait:
            barrier.wait()
        return editor.request("POST", apply, headers={"If-Match": tag}, json={"revision": 2})

    with ThreadPoolExecutor(max_workers=2) as pool:
        a, b = [future.result() for future in [pool.submit(send, True), pool.submit(send, True)]]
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
    assert p.get(other_diff).json() == separate
    assert editor.request("GET", p.path + PINS, auth=False).json() == [other["pin"]]
    assert as_key(editor, approved, "GET", p.path + thread).json() == history
    assert editor.request("GET", first["message"]["annotation"]["image_url"]).content == png
    p.mutate("POST", thread, 201, json=note("Follow-up after Apply"))
    latest = p.get("/scene-objects").headers["etag"]
    assert latest != a.headers["etag"]
    editor.request("POST", apply, 409, headers={"If-Match": latest}, json={"revision": 2})
    assert p.get(diff).json()["receipt"] == a.json()
    after_reply = p.get(thread).json()
    editor.stop()
    editor.start()
    assert send().json() == a.json()
    assert p.get("/scene-objects").headers["etag"] == latest
    assert p.get(thread).json() == after_reply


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


def reference(asset):
    return {"asset_id": asset["id"], "file_id": asset["primary_file_id"]}


def replace(editor, project, diff, *ops, revision=0):
    return editor.request(
        "PUT", project.path + diff, json={"revision": revision, "operations": ops}
    )


def new_diff(project, **fields):
    root = project.mutate("POST", CREATE, 201, json=note("Review", position=[0, 0, 0], **fields))
    return pin_thread(root.json()["pin"]["id"]) + "/scene-diff"


def test_pending_scene_diff_discovery_is_scoped_read_only_and_excludes_receipts(editor, provision):
    p = editor.project()
    other = editor.project()
    pending = "/comment-scene-diffs"
    own = [new_diff(p), new_diff(p)]
    applied = new_diff(p)
    new_diff(p)  # No draft.
    replace(editor, other, new_diff(other), add_model(str(uuid4())))
    for path in [own[0], applied]:
        replace(editor, p, path, add_model(str(uuid4())))
    p.mutate("POST", applied + "/apply", json={"revision": 1})
    (saved,) = p.get("/scene-objects").json()
    linked = new_diff(p, scene_object_id=saved["id"])
    # An applied pin is hidden even though its placement association can still block a delete.
    replace(editor, p, linked, add_model(str(uuid4())))
    p.mutate("POST", linked + "/apply", json={"revision": 1})
    archived_model = p.get("/scene-objects").json()[-1]["id"]
    suspended = new_diff(p, scene_object_id=archived_model)
    replace(editor, p, suspended, add_model(str(uuid4())))
    suspended_id = suspended.split("/")[2]
    p.mutate("POST", CONVERT, json=conversion(suspended_id, lift=0.75))
    # Keep only the archive's placement reference, as in older stored conversions.
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db, db:
        db.execute("UPDATE comment_pins SET scene_object_id = NULL WHERE id = ?", (suspended_id,))
    p.mutate("POST", pin_thread(own[0].split("/")[2]), 201, json=note("Private reply"))
    replace(
        editor,
        p,
        own[1],
        add_model(str(uuid4())),
        {"op": "delete_model", "object_id": archived_model},
    )

    expect = []
    for path in own:
        pin = path.split("/")[2]
        expect.append({"pin_id": pin, "pin_ids": [pin], **p.get(path).json()})
    expect.sort(key=lambda proposal: proposal["pin_id"])
    before_scene = p.get("/scene-objects")
    before = p.get(pending)
    assert before.headers["cache-control"] == "private, no-store"
    assert "etag" not in before.headers  # Draft replacement need not change scene_revision.
    assert before.json() == {
        "scene_revision": int(before_scene.headers["etag"].strip('"')),
        "proposals": expect,
        "protected_object_ids": sorted([saved["id"], archived_model]),
    }
    assert p.get(pending).json() == before.json()
    rejected = p.mutate("POST", own[1] + "/apply", 409, json={"revision": 1})
    assert (
        rejected.json()["detail"] == "Operation 2: Scene object is referenced by a comment thread"
    )
    assert p.get(pending).json() == before.json()
    for key in (
        {},
        provision(approved=False),
        provision(approved=True),
        issue(editor, "agent")[1],
        issue(editor, "worker")[1],
    ):
        as_key(editor, key, "GET", p.path + pending, 401)
    editor.request("GET", f"/api/v1/projects/{uuid4()}" + pending, 404)
    assert editor.project().get(pending).json()["proposals"] == []

    revised = replace(editor, p, own[0], add_model(str(uuid4())), revision=1).json()
    expect = [
        {**entry, **revised} if entry["pin_id"] == own[0].split("/")[2] else entry
        for entry in expect
    ]
    assert p.get(pending).json() == {**before.json(), "proposals": expect}
    after_scene = p.get("/scene-objects")
    assert after_scene.content == before_scene.content
    assert after_scene.headers["etag"] == before_scene.headers["etag"]


def test_scene_diff_light_subtype_conflict_rolls_back_scene_and_draft(editor):
    p = editor.project()
    ambient = {"type": "ambient", "color": "#ffffff", "intensity": 0.5}
    light = p.mutate("POST", "/scene-objects", 201, json={"light": ambient}).json()
    diff = new_diff(p)
    before = p.get("/scene-objects")
    project_before = p.get()
    create = add_model(str(uuid4()))
    point = {"type": "point", "color": "#33ee77", "intensity": 1, "cast_shadow": True}
    update = {"op": "update_light", "object_id": light["id"], "changes": {"light": point}}
    saved = replace(editor, p, diff, create, update)
    draft = saved.json()
    assert draft["state"] == "draft" and draft["receipt"] is None
    assert "etag" not in saved.headers

    invalid = {**update, "changes": {"light": {**point, "intensity": -1}}}
    editor.request(
        "PUT",
        p.path + diff,
        422,
        json={"revision": draft["revision"], "operations": [create, invalid]},
    )
    conflict = editor.request(
        "POST",
        p.path + diff + "/apply",
        409,
        headers={"If-Match": before.headers["etag"]},
        json={"revision": draft["revision"]},
    )
    assert conflict.json()["detail"] == (
        "Operation 2: Light settings must match the existing scene light type"
    )
    after = p.get("/scene-objects")
    assert after.json() == before.json() == [light]
    assert after.headers["etag"] == before.headers["etag"]
    assert p.get().json() == project_before.json()
    assert p.get(diff).json() == draft


def test_scene_diff_model_swap_lights_and_supported_environment_setting(editor):
    p = editor.project()
    source = upload(editor, gaussian_ply((0, 0, 0), (1, 1, 1)))
    replacement_bytes = gaussian_ply((-5, -2, -3), (3, 7, 4))
    replacement = upload(editor, replacement_bytes)
    first_sky, second_sky = (
        upload(editor, _png(), "png"),
        upload(editor, _png(rgb=b"\x05\x06\x07"), "png"),
    )
    model, temp_light, light, sky = [str(uuid4()) for _ in range(4)]
    point = {"type": "point", "color": "#33ee77", "intensity": 1, "cast_shadow": True}
    direction = {"type": "ambient", "color": "#ffffff", "intensity": 0.5}
    diff = new_diff(p)
    replace(
        editor,
        p,
        diff,
        {
            "op": "create_model",
            "object_id": model,
            "data": {"name": "Model", "asset": reference(source)},
        },
        {"op": "update_model", "object_id": model, "changes": {"asset": reference(replacement)}},
        {
            "op": "create_light",
            "object_id": temp_light,
            "data": {"name": "Temp", "light": direction},
        },
        {"op": "delete_light", "object_id": temp_light},
        {"op": "create_light", "object_id": light, "data": {"name": "Point", "light": point}},
        {
            "op": "update_light",
            "object_id": light,
            "changes": {"light": {**point, "intensity": 3}, "position": [3, 1, 0]},
        },
        {"op": "set_skybox", "object_id": sky, "asset": reference(first_sky)},
    )
    p.mutate("POST", diff + "/apply", json={"revision": 1})
    saved, lamp, background = p.get("/scene-objects").json()
    assert saved["id"] == model and saved["library_asset_id"] == replacement["id"]
    assert saved["library_asset_file_id"] == replacement["primary_file_id"]
    assert lamp["id"] == light and lamp["light"] == {**point, "intensity": 3}
    assert lamp["position"] == [3, 1, 0]
    assert background["id"] == sky and background["skybox"] and background["visible"]
    assert background["library_asset_id"] == first_sky["id"]
    assert editor.client.get(saved["download_url"]).content == replacement_bytes
    assert p.get().json()["bbox"] == {"min": [-5, -2, -3], "max": [3, 7, 4]}

    diff = new_diff(p)
    replace(
        editor,
        p,
        diff,
        {"op": "set_skybox", "object_id": sky, "asset": reference(second_sky), "visible": False},
    )
    p.mutate("POST", diff + "/apply", json={"revision": 1})
    hidden = p.get("/scene-objects").json()[-1]
    assert hidden["id"] == sky and not hidden["visible"]
    assert hidden["library_asset_id"] == second_sky["id"]
    diff = new_diff(p)
    replace(editor, p, diff, {"op": "set_skybox", "object_id": sky, "asset": None})
    p.mutate("POST", diff + "/apply", json={"revision": 1})
    assert p.get("/scene-objects").json() == [saved, lamp]
    assert {row["id"] for row in editor.request("GET", "/api/v1/library").json()} == {
        ref["id"] for ref in (source, replacement, first_sky, second_sky)
    }


def test_scene_diff_rejects_bad_inputs_pin_links_missing_asset_and_aborted_receipt(editor):
    p = editor.project()
    model = p.mutate("POST", "/scene-objects", 201, json={"primitive": '{"type":"cube"}'}).json()[
        "id"
    ]
    linked = new_diff(p, scene_object_id=model).removesuffix("/scene-diff")
    diff = new_diff(p)
    first = add_model(str(uuid4()))
    original = replace(editor, p, diff, first, {"op": "delete_model", "object_id": model}).json()
    before = p.get("/scene-objects")
    link_before = p.get(linked).json()
    p.mutate("POST", diff + "/apply", 409, json={"revision": 1})
    assert p.get(linked).json() == link_before
    assert p.get(diff).json() == original

    route = p.path + diff
    wrong_op = {"op": "request", "method": "DELETE", "path": "/scene-objects"}
    editor.request("PUT", route, 422, json={"revision": 1, "operations": [first, wrong_op]})
    editor.request("PUT", route, 422, json={"revision": 1, "operations": [first] * 65})
    editor.request(
        "PUT",
        route,
        413,
        content=(b" " * 4096 for _ in range(17)),
        headers={"Content-Type": "application/json"},
    )
    editor.request("PUT", route, 401, auth=False, content=b" " * 70000)
    editor.request("POST", route + "/apply", 413, content=b" " * 1025)
    assert p.get(diff).json() == original

    disappearing = upload(editor)
    missing = {
        "op": "create_model",
        "object_id": str(uuid4()),
        "data": {"name": "Missing", "asset": reference(disappearing)},
    }
    next_draft = replace(editor, p, diff, first, missing, revision=1).json()
    editor.request("DELETE", f"/api/v1/library/{disappearing['id']}", 204)
    p.mutate("POST", diff + "/apply", 409, json={"revision": 2})
    assert p.get(diff).json() == next_draft
    assert p.get("/scene-objects").content == before.content
    assert p.get("/scene-objects").headers["etag"] == before.headers["etag"]

    final = replace(editor, p, diff, first, revision=2).json()
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db, db:
        db.execute("""CREATE TRIGGER fail_diff_receipt BEFORE UPDATE ON scene_proposals
                      WHEN NEW.applied_scene_revision IS NOT NULL
                      BEGIN SELECT RAISE(ABORT, 'fixture receipt failure'); END""")
    p.mutate("POST", diff + "/apply", 500, json={"revision": 3})
    assert p.get(diff).json() == final
    assert p.get("/scene-objects").content == before.content
    assert p.get("/scene-objects").headers["etag"] == before.headers["etag"]
    assert p.get(linked).json() == link_before
