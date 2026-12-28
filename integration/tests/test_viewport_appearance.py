"""Project appearance through the actual editor, public and proposal HTTP contracts."""

import json
import sqlite3
from contextlib import closing
from uuid import uuid4

import pytest
from test_comment_threads import CREATE, note, pin_thread

KEY = "viewport_appearance"
DEFAULT = {
    "background": {"light": None, "dark": None},
    "vignette": {
        "enabled": False,
        "size": 0.38,
        "intensity": 0.22,
        "softness": 1.0,
        "tint": "#3b2e25",
    },
}
BACKGROUND = {"light": "#d8c8b7", "dark": "#39302b"}
VIGNETTE = {"enabled": True, "size": 0.62, "intensity": 0.37, "softness": 0.45, "tint": "#302016"}
SET_BACKGROUND = {"op": "set_viewport_background", "changes": BACKGROUND}
SET_VIGNETTE = {"op": "set_viewport_vignette", "changes": VIGNETTE}


def database_value(editor, project):
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db:
        (raw,) = db.execute(
            "SELECT viewport_appearance FROM projects WHERE id = ?", (project.id,)
        ).fetchone()
    return json.loads(raw) if raw is not None else None


def test_appearance_patch_clear_and_reload(editor):
    p = editor.project()
    first = editor.request("GET", p.path, auth=False)
    assert first.json()[KEY] == DEFAULT
    assert database_value(editor, p) is None
    assert p.mutate("PATCH", json={KEY: {"background": BACKGROUND}}).json()[KEY] == {
        **DEFAULT,
        "background": BACKGROUND,
    }
    enabled = p.mutate("PATCH", json={KEY: {"vignette": {"enabled": True}}})
    assert enabled.json()[KEY] == {
        "background": BACKGROUND,
        "vignette": {**DEFAULT["vignette"], "enabled": True},
    }
    new = p.mutate("PATCH", json={KEY: {"vignette": VIGNETTE}})
    assert new.json()[KEY] == {"background": BACKGROUND, "vignette": VIGNETTE}
    for payload in (
        {},
        {"name": None},
        {KEY: {}},
        {KEY: None},
        {KEY: {"background": {"light": "red"}, "vignette": {"enabled": False}}},
        {KEY: {"vignette": {"size": 1.1}}},
        {KEY: {"vignette": {"softness": "0.5"}}},
        {KEY: {"vignette": {"enabled": 1}}},
        {KEY: {"vignette": {"anything": 1}}},
    ):
        p.mutate("PATCH", expected=422, json=payload)
    editor.request(
        "PATCH",
        p.path,
        409,
        headers={"If-Match": first.headers["etag"]},
        json={KEY: {"vignette": None}},
    )
    editor.request(
        "PATCH",
        p.path,
        401,
        auth=False,
        headers={"If-Match": new.headers["etag"]},
        json={KEY: {"vignette": None}},
    )
    assert p.get().json() == new.json() and p.get().headers["etag"] == new.headers["etag"]
    light_cleared = {"light": None, "dark": BACKGROUND["dark"]}
    assert p.mutate("PATCH", json={KEY: {"background": {"light": None}}}).json()[KEY] == {
        "background": light_cleared,
        "vignette": VIGNETTE,
    }
    assert p.mutate("PATCH", json={"name": "Rename only"}).json()[KEY] == {
        "background": light_cleared,
        "vignette": VIGNETTE,
    }
    final = p.mutate("PATCH", json={KEY: {"vignette": None}})
    assert final.json()[KEY] == {**DEFAULT, "background": light_cleared}
    editor.stop()
    editor.start()
    fresh = editor.request("GET", p.path, auth=False)
    assert fresh.json() == final.json() and fresh.headers["etag"] == final.headers["etag"]
    assert database_value(editor, p) == fresh.json()[KEY]
    assert p.mutate("PATCH", json={KEY: {"background": {"dark": None}}}).json()[KEY] == DEFAULT
    assert database_value(editor, p) is None


@pytest.mark.parametrize(
    "operations", [[SET_BACKGROUND], [SET_VIGNETTE], [SET_BACKGROUND, SET_VIGNETTE]]
)
def test_appearance_draft_apply_exact_revision(editor, operations):
    p = editor.project()
    pin = p.mutate(
        "POST", CREATE, 201, json=note("Viewport appearance", position=[1, 0, 0])
    ).json()["pin"]
    suffix = pin_thread(pin["id"]) + "/scene-diff"
    before = p.get()
    headers = {"If-Match": before.headers["etag"]}
    draft_path = p.path + suffix
    draft = editor.request("PUT", draft_path, json={"revision": 0, "operations": operations}).json()
    assert draft["operations"] == operations and draft["revision"] == 1
    assert p.get(suffix).json() == draft
    guest = editor.request("GET", p.path + "/public-comment-scene-diffs", auth=False).json()
    assert guest["scene_revision"] == before.json()["revision"]
    assert guest["preview_assets"] == []
    assert [(item["pin_id"], item["operations"]) for item in guest["proposals"]] == [
        (pin["id"], operations)
    ]
    invalid = [*operations, {"op": "set_viewport_background", "changes": {"light": "#fff"}}]
    editor.request("PUT", draft_path, 422, json={"revision": 1, "operations": invalid})
    assert p.get(suffix).json() == draft
    editor.request(
        "POST", draft_path + "/apply", 401, auth=False, headers=headers, json={"revision": 1}
    )
    editor.request("POST", draft_path + "/apply", 409, headers=headers, json={"revision": 2})
    assert p.get().json() == before.json() and database_value(editor, p) is None
    stale = p.mutate("PATCH", json={"name": "Intervening rename"})
    editor.request("POST", draft_path + "/apply", 409, headers=headers, json={"revision": 1})
    assert p.get().json() == stale.json() and p.get(suffix).json() == draft
    applied = p.mutate("POST", suffix + "/apply", json={"revision": 1})
    saved = p.get()
    expected = {
        "background": BACKGROUND if SET_BACKGROUND in operations else DEFAULT["background"],
        "vignette": VIGNETTE if SET_VIGNETTE in operations else DEFAULT["vignette"],
    }
    assert saved.json()[KEY] == expected == database_value(editor, p)
    assert saved.headers["etag"] == applied.headers["etag"]
    assert p.get(suffix).json()["receipt"] == applied.json()
    editor.stop()
    editor.start()
    assert editor.request("GET", p.path, auth=False).json() == saved.json()
    assert p.get(suffix).json()["receipt"] == applied.json()


def test_failed_later_operation_rolls_back_appearance(editor):
    p = editor.project()
    pin = p.mutate(
        "POST", CREATE, 201, json=note("Invalid scene target", position=[1, 0, 0])
    ).json()["pin"]
    suffix = pin_thread(pin["id"]) + "/scene-diff"
    operations = [SET_BACKGROUND, SET_VIGNETTE, {"op": "delete_model", "object_id": str(uuid4())}]
    draft = editor.request("PUT", p.path + suffix, json={"revision": 0, "operations": operations})
    before = p.get()
    p.mutate("POST", suffix + "/apply", 409, json={"revision": 1})
    assert p.get().json() == before.json()
    assert p.get().headers["etag"] == before.headers["etag"]
    assert p.get(suffix).json() == draft.json()
    assert database_value(editor, p) is None
