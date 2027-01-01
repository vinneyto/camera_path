"""Project duplication through authenticated loopback HTTP and migrated SQLite."""

import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from threading import Barrier
from uuid import uuid4

from conftest import Project
from test_api_keys import KEYS, issue
from test_comment_scene_decomposition import command, two_branches
from test_comment_scene_diff import add_model, new_diff, replace
from test_library import upload
from test_project_timeline import scene_point
from test_scene_groups import BOX, EXACT, OBJECTS
from test_scene_skybox import _png
from test_timeline_visibility import key, track
from test_viewport_appearance import BACKGROUND, VIGNETTE

PROJECTS = "/api/v1/projects"
COMPILED = "/trajectory/compiled"
CURVE = {
    "id": "route-a",
    "name": "Camera route",
    "segments": [{"p0": [0, 3, 5], "p1": [0, 3, 4], "p2": [1, 3, 4], "p3": [1, 3, 5]}],
}


def test_duplicate_saved_project_and_replay_original_request(editor):
    source = editor.project("Source")
    source.anchor("Saved anchor")
    before = source.get()
    body = {"request_id": str(uuid4())}
    headers = {"If-Match": before.headers["etag"]}
    operation = source.path + "/duplicate"
    editor.request("POST", operation, 401, auth=False, headers=headers, json=body)
    editor.request("POST", operation, 428, json=body)
    editor.request("POST", operation, 409, headers={"If-Match": '"0"'}, json=body)
    assert editor.request("GET", "/api/v1/projects").json() == [before.json()]

    # Drop the response body carrying the new identity; recover from the public
    # catalogue and then from the exact request after the source has advanced.
    with editor.client.stream(
        "POST", operation, headers={**headers, "Authorization": f"Bearer {editor.token}"}, json=body
    ) as lost:
        assert lost.status_code == 201 and lost.headers["etag"] == '"0"'
    (committed,) = [row for row in editor.request("GET", PROJECTS).json() if row["id"] != source.id]
    source.mutate("PATCH", json={"name": "Advanced source"})
    editor.stop()
    editor.start()
    saved = editor.request("POST", operation, 201, headers=headers, json=body)
    assert saved.json() == committed
    copy = Project(editor, saved.json()["id"])
    assert copy.id != source.id
    assert saved.json()["name"] == "Source (copy)"
    assert copy.get().json() == saved.json()
    assert saved.headers["etag"] == copy.get().headers["etag"] == '"0"'
    assert source.get().json()["name"] == "Advanced source"
    (original_anchor,) = source.get("/anchors").json()
    (cloned_anchor,) = copy.get("/anchors").json()
    assert cloned_anchor["id"] != original_anchor["id"]
    assert cloned_anchor == {**original_anchor, "id": cloned_anchor["id"]}

    editor.request("POST", operation, 409, headers=headers, json={**body, "name": "Different"})
    editor.request(
        "POST", operation, 409, headers={"If-Match": source.get().headers["etag"]}, json=body
    )
    assert len(editor.request("GET", "/api/v1/projects").json()) == 2
    copy.mutate("DELETE", expected=204)
    editor.request("POST", operation, 409, headers=headers, json=body)
    assert editor.request("GET", PROJECTS).json() == [source.get().json()]
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db:
        assert db.execute("SELECT copy_id FROM project_duplicate_receipts").fetchall() == [(None,)]
    source.mutate("DELETE", expected=204)
    editor.request("POST", operation, 404, headers=headers, json=body)
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db:
        assert not db.execute("SELECT 1 FROM project_duplicate_receipts").fetchall()


def test_duplicate_parallel_and_actor_scope(editor):
    source = editor.project("x" * 128)
    other_source = editor.project("Other source")
    operation = source.path + "/duplicate"
    agent_key, agent = issue(editor, "agent")
    _, worker = issue(editor, "worker")
    body = {"request_id": str(uuid4()), "name": "Named duplicate"}
    headers = {"If-Match": '"0"'}
    editor.request("POST", operation, 401, auth=False, headers={**worker, **headers}, json=body)
    editor.request("POST", operation, 422, headers=headers.copy(), json={"request_id": "invalid"})
    editor.request("POST", operation, 422, headers=headers.copy(), json={**body, "name": ""})
    assert len(editor.request("GET", PROJECTS).json()) == 2
    start = Barrier(2, timeout=5)

    def send():
        start.wait()
        return editor.request("POST", operation, 201, headers=headers.copy(), json=body).json()

    with ThreadPoolExecutor(max_workers=2) as pool:
        first, second = [job.result() for job in [pool.submit(send), pool.submit(send)]]
    assert first == second and first["name"] == "Named duplicate"
    assert len(editor.request("GET", PROJECTS).json()) == 3
    copy = Project(editor, first["id"])
    copy.mutate("PATCH", json={"name": "Edited copy"})
    assert editor.request("POST", operation, 201, headers=headers.copy(), json=body).json() == (
        copy.get().json()
    )
    agent_copy = editor.request(
        "POST", operation, 201, auth=False, headers={**agent, **headers}, json=body
    ).json()
    assert agent_copy["id"] != copy.id
    assert (
        editor.request(
            "POST", operation, 201, auth=False, headers={**agent, **headers}, json=body
        ).json()
        == agent_copy
    )
    editor.request("DELETE", f"{KEYS}/{agent_key['id']}", 204)
    editor.request("POST", operation, 401, auth=False, headers={**agent, **headers}, json=body)
    assert other_source.mutate("POST", "/duplicate", 201, json=body).json()["id"] not in {
        copy.id,
        agent_copy["id"],
    }
    default = source.mutate("POST", "/duplicate", 201, json={"request_id": str(uuid4())})
    assert default.json()["name"] == "x" * 121 + " (copy)"


def test_duplicate_copies_renderable_geometry_and_remaps_playback(editor):
    source = editor.project("Populated scene")
    base = upload(editor, two_branches(), "glb")
    panorama = upload(editor, _png(), "png")

    def place(**data):
        return source.mutate("POST", OBJECTS, 201, json=data).json()["id"]

    # Use a non-primary file produced by the real Library decomposition path.
    decomposition = new_diff(source)
    uncut = place(library_asset_id=base["id"])
    draft = replace(editor, source, decomposition, command(uncut)).json()
    source.mutate("POST", decomposition + "/apply", json={"revision": draft["revision"]})
    part = next(
        obj
        for obj in source.get(OBJECTS).json()
        if obj["parent_id"] == uncut and obj["format"] == "glb"
    )
    derived = editor.request("GET", f"/api/v1/library/{part['library_asset_id']}").json()
    file_id = next(
        file["id"] for file in derived["files"] if file["id"] != derived["primary_file_id"]
    )
    shared = {"library_asset_id": derived["id"], "library_asset_file_id": file_id}
    first = place(**shared, local_matrix=EXACT)
    second = place(**shared, position=[2, 0, 0])
    third = place(**BOX, position=[0, 2, 0])
    inner = source.mutate(
        "POST", OBJECTS + "/group", 201, json={"object_ids": [first, second]}
    ).json()["id"]
    outer = source.mutate(
        "POST", OBJECTS + "/group", 201, json={"object_ids": [inner, third]}
    ).json()["id"]
    source.mutate("PATCH", f"{OBJECTS}/{second}", json={"visible": False})
    place(light={"type": "ambient", "intensity": 1.5, "color": "#fedcba"})
    place(library_asset_id=panorama["id"], skybox=True)
    source.mutate("PUT", "/cover", json={"asset_id": panorama["id"]})
    source.mutate(
        "PATCH", json={"viewport_appearance": {"background": BACKGROUND, "vignette": VIGNETTE}}
    )

    distance, area, label = (
        source.mutate("POST", suffix, 201, json=data).json()["id"]
        for suffix, data in (
            ("/distance-measurements", {"start": [1, 2, 3], "end": [1, 5, 7]}),
            ("/area-measurements", {"vertices": [[-0.0, 0, 0], [1, 0, 0], [1, 2, 0]]}),
            ("/scene-text-labels", {"text": "Scene label", "position": [1, 2, 3]}),
        )
    )
    anchors = [source.anchor(f"Anchor {x}", (x, 0, 0))["id"] for x in (0, 5)]
    source.mutate("POST", "/segments/spline", 201, json={"anchor_ids": anchors})
    point = scene_point(source, "Focus")
    aim = {"kind": "look_at_point", "scene_point_id": point}
    focus = {"kind": "scene_point", "scene_point_id": point}
    source.mutate("PATCH", "/camera", json={"default_aim": aim})
    for path, data in (
        ("/motion", {"speed": 2.5}),
        ("/camera", {"aim": aim}),
        ("/camera/orientation", {"orientation": {"yaw_deg": 25}}),
        ("/camera/depth-of-field", {"focus": focus}),
    ):
        source.mutate("POST", path + "/keyframes", 201, json={"path_position": 0.3, **data})
    source.mutate("PATCH", "/camera/lidar", json={"vertical_fov_deg": 72})
    source.mutate("PUT", "/trajectory-objects", json={"trajectory_objects": [CURVE]})

    def target(kind, id_):
        return {"kind": kind, "id": id_}

    def effect(kind, kind_of_target, id_, **extra):
        return {
            "kind": kind,
            "target": target(kind_of_target, id_),
            "start_seconds": 1,
            "duration_seconds": 2,
            **extra,
        }

    def camera_track(kind):
        return {
            "kind": kind,
            "keys": [
                {
                    "id": "route-key",
                    "time_seconds": 0,
                    "value": {"kind": "trajectory", "trajectory_id": CURVE["id"], "u": 0.5},
                }
            ],
        }

    dead = place(**BOX)
    source.mutate(
        "PATCH",
        "/timeline",
        json={
            "duration_seconds": 6,
            "camera_position": camera_track("camera_position"),
            "camera_orientation": camera_track("camera_orientation"),
            "camera_fov": {
                "kind": "camera_fov",
                "keys": [
                    {
                        "id": "lens-key",
                        "time_seconds": 0,
                        "fov_degrees": 45,
                    }
                ],
            },
            "aim": {
                "kind": "camera_aim",
                "keys": [
                    {"id": "aim-key", "time_seconds": 0, "aim": aim},
                ],
            },
            "depth_of_field": {
                "kind": "depth_of_field",
                "keys": [
                    {"id": "focus-key", "time_seconds": 1, "focus": focus},
                ],
            },
            "visibility_tracks": [
                track(outer, key("toggle", 0, True), key("hide", 5, False), kind="group"),
                track(area, key("toggle", 1, False), kind="area_measurement"),
                track(dead, key("show", 1, True)),
            ],
            "drop_in_tracks": [effect("drop_in", "placement", first, distance_metres=2)],
            "fade_in_tracks": [
                effect("fade_in", "placement", first),
                effect("fade_in", "text_label", label),
            ],
            "fade_out_tracks": [effect("fade_out", "distance_measurement", distance)],
            "explode_tracks": [
                {
                    "kind": "explode",
                    "target": target("group", inner),
                    "keys": [
                        {"id": "spread", "time_seconds": 2, "spread_metres": 0.75},
                    ],
                }
            ],
        },
    )
    source.mutate("DELETE", f"{OBJECTS}/{dead}", 204)
    replace(editor, source, new_diff(source), add_model(str(uuid4())))
    source.mutate("POST", "/chat/user-messages", 201, json={"message": "Keep only on source"})
    sections = (
        "/anchors",
        "/scene-points",
        "/distance-measurements",
        "/area-measurements",
        "/scene-text-labels",
    )
    paths = (
        *sections,
        OBJECTS,
        "/trajectory",
        COMPILED,
        "/motion",
        "/camera",
        "/camera/orientation",
        "/camera/depth-of-field",
        "/camera/lidar",
    )
    snapshot = {path: source.get(path).json() for path in paths}
    metadata = source.get().json()
    catalogue = editor.request("GET", "/api/v1/library", auth=False).json()
    saved = source.mutate("POST", "/duplicate", 201, json={"request_id": str(uuid4())})
    copy = Project(editor, saved.json()["id"])
    assert saved.json() == {
        **metadata,
        "id": copy.id,
        "name": "Populated scene (copy)",
        "revision": 0,
    }

    copied = {}
    for path in paths:
        response = editor.request("GET", copy.path + path, auth=False)
        assert response.headers["etag"] == '"0"'
        copied[path] = response.json()
    assert editor.request("GET", "/api/v1/library", auth=False).json() == catalogue
    cover = f"/cover/{metadata['cover_version']}"
    assert source.get(cover).content == copy.get(cover).content
    assert len(snapshot[OBJECTS]) == len(copied[OBJECTS])
    ids = {x["id"]: y["id"] for x, y in zip(snapshot[OBJECTS], copied[OBJECTS], strict=True)}
    assert ids.keys().isdisjoint(ids.values())
    for original, duplicate in zip(snapshot[OBJECTS], copied[OBJECTS], strict=True):
        assert {k: v for k, v in duplicate.items() if k != "download_url"} == {
            **{k: v for k, v in original.items() if k != "download_url"},
            "id": ids[original["id"]],
            "project_id": copy.id,
            "parent_id": ids.get(original["parent_id"]),
        }
        if original["download_url"]:
            assert editor.request("GET", duplicate["download_url"], auth=False).content == (
                editor.request("GET", original["download_url"], auth=False).content
            )

    for path in sections:
        originals = sorted(snapshot[path], key=lambda row: row.get("label", ""))
        duplicates = sorted(copied[path], key=lambda row: row.get("label", ""))
        for original, duplicate in zip(originals, duplicates, strict=True):
            ids[original["id"]] = duplicate["id"]
            assert original["id"] != duplicate["id"]
            expected = {**original, "id": duplicate["id"]}
            if "project_id" in expected:
                expected["project_id"] = copy.id
            assert duplicate == expected

    (before_curve,) = snapshot[COMPILED]["trajectory_objects"]
    (after_curve,) = copied[COMPILED]["trajectory_objects"]
    ids[before_curve["id"]] = after_curve["id"]
    assert before_curve["id"] != after_curve["id"]
    (before_segment,) = snapshot["/trajectory"]["segments"]
    (after_segment,) = copied["/trajectory"]["segments"]
    assert after_segment["id"] != before_segment["id"]
    ids[before_segment["id"]] = after_segment["id"]
    assert after_segment == {
        **before_segment,
        "id": after_segment["id"],
        "anchor_ids": [ids[a] for a in anchors],
    }
    (before_stale,) = snapshot[COMPILED]["timeline"]["stale_visibility_tracks"]
    (after_stale,) = copied[COMPILED]["timeline"]["stale_visibility_tracks"]
    assert before_stale["target"]["id"] == dead
    ids[dead] = after_stale["target"]["id"]
    assert ids[dead] not in ids and ids[dead] not in {row["id"] for row in copied[OBJECTS]}

    def assert_playback(before, after):
        if isinstance(before, dict):
            assert before.keys() == after.keys()
            for k, v in before.items():
                if k == "project_id":
                    assert v == source.id and after[k] == copy.id
                elif k in {"scene_point_id", "trajectory_id"} or (k == "id" and v in ids):
                    assert after[k] == ids[v]
                elif k == "source_segment_id":
                    curve, separator, index = v.partition(":")
                    assert after[k] == ids[curve] + separator + index
                elif k == "keyframes" and isinstance(v, dict):
                    pairs = sorted((frame["path_position"], id_) for id_, frame in v.items())
                    clones = sorted(
                        (frame["path_position"], id_) for id_, frame in after[k].items()
                    )
                    for (_, old_id), (_, new_id) in zip(pairs, clones, strict=True):
                        assert old_id not in after[k]
                        assert new_id == after[k][new_id]["id"]
                        assert_playback(v[old_id], after[k][new_id])
                elif k == "id":
                    assert after[k] != v
                else:
                    assert_playback(v, after[k])
        elif isinstance(before, list):
            for x, y in zip(before, after, strict=True):
                assert_playback(x, y)
        else:
            assert before == after

    assert_playback({**snapshot[COMPILED], "revision": 0}, copied[COMPILED])
    for path in (
        "/motion",
        "/camera",
        "/camera/orientation",
        "/camera/depth-of-field",
        "/camera/lidar",
    ):
        assert_playback(snapshot[path], copied[path])
    assert source.get("/scene-history").json()["undo"]
    assert copy.get("/scene-history").json() == {"revision": 0, "undo": [], "redo": []}
    assert source.get("/comment-scene-diffs").json()["proposals"]
    assert copy.get("/comment-scene-diffs").json()["proposals"] == []
    assert source.get("/chat/messages").json() and copy.get("/chat/messages").json() == []
    assert source.get("/comment-pins").json() and copy.get("/comment-pins").json() == []
    copy.mutate("PATCH", f"{OBJECTS}/{ids[first]}", json={"visible": False})
    assert copy.get(OBJECTS).headers["etag"] == '"1"'
    assert {path: source.get(path).json() for path in paths} == snapshot
    assert source.get().json() == metadata


def test_duplicate_rolls_back_late_failure_and_rejects_nonpublic_asset(editor):
    source = editor.project()
    asset = upload(editor)
    source.mutate("POST", OBJECTS, 201, json={"library_asset_id": asset["id"]})
    source.anchor()
    before = source.get().json()
    body = {"request_id": str(uuid4())}
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db, db:

        def verify_rolled_back():
            assert editor.request("GET", PROJECTS).json() == [before]
            assert db.execute("SELECT project_id FROM anchors").fetchall() == [(source.id,)]
            assert db.execute("SELECT project_id FROM scene_objects").fetchall() == [(source.id,)]
            assert not db.execute("SELECT 1 FROM project_duplicate_receipts").fetchall()
            assert not db.execute("PRAGMA foreign_key_check").fetchall()

        (original_key,) = db.execute(
            "SELECT object_key FROM library_assets WHERE id=?", (asset["id"],)
        ).fetchone()
        db.execute(
            "UPDATE library_assets SET object_key='_comment_annotations/fixture' WHERE id=?",
            (asset["id"],),
        )
        db.commit()
        editor.request("GET", f"/api/v1/library/{asset['id']}", 404, auth=False)
        assert (
            source.mutate("POST", "/duplicate", 409, json=body).json()["code"]
            == "reference_conflict"
        )
        verify_rolled_back()
        db.execute("UPDATE library_assets SET object_key=? WHERE id=?", (original_key, asset["id"]))
        db.execute("""
            CREATE TRIGGER reject_duplicate_receipt BEFORE INSERT ON project_duplicate_receipts
            BEGIN SELECT RAISE(ABORT, 'fixture failure after graph insert'); END
        """)
        db.commit()
        # An unhandled SQL fault makes Uvicorn close the failed request's
        # connection. Make the independent readback use a new connection.
        editor.request(
            "POST",
            source.path + "/duplicate",
            500,
            headers={"If-Match": source.get().headers["etag"], "Connection": "close"},
            json=body,
        )
        verify_rolled_back()
        db.execute("DROP TRIGGER reject_duplicate_receipt")
    assert source.mutate("POST", "/duplicate", 201, json=body).json()["id"] != source.id
