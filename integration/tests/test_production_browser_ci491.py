"""Opt-in Chromium contract against an already-built production frontend (#491)."""

import json
import os
import subprocess

import pytest
from conftest import ROOT, Project
from production_browser import production_browser_session as production_browser_session
from production_browser import wait_for_project
from test_library import upload
from test_shared_model_source_browser import triangle

pytestmark = pytest.mark.skipif(
    os.environ.get("CP491_RUN") != "1", reason="opt-in production browser"
)


def test_production_live_scene(production_browser_session):
    backend, origin, artifacts = production_browser_session
    artifacts = artifacts / "live-scene"
    artifacts.mkdir(parents=True, exist_ok=True)
    project = backend.project("Production browser scene")
    red = upload(backend, triangle([1, 0.012, 0.012]), "glb")
    blue = upload(backend, triangle([0.012, 0.012, 1]), "glb")
    first = project.mutate(
        "POST",
        "/scene-objects",
        201,
        json={"library_asset_id": red["id"], "position": [-0.6, 0, 0]},
    ).json()
    wait_for_project(origin, project)
    config = {
        "origin": origin,
        "backend": backend.url,
        "project": project.id,
        "initialEtag": project.get().headers["etag"],
        "initialPlacement": first["id"],
        "lateAsset": blue["id"],
        "artifacts": str(artifacts),
    }
    log_path = artifacts / "browser.log"
    with log_path.open("w") as log:
        result = subprocess.run(
            ["node", "scripts/production-browser-ci491.mjs"],
            cwd=ROOT / "frontend",
            env={
                **os.environ,
                "CP491_FIXTURE": json.dumps(config),
                "CP491_EDITOR_TOKEN": backend.token,
            },
            check=False,
            timeout=110,
            stdout=log,
            stderr=subprocess.STDOUT,
        )
    output = log_path.read_text()
    assert result.returncode == 0, output
    print(output.strip())
    actual = project.get("/scene-objects").json()
    assert {obj["library_asset_id"] for obj in actual} == {red["id"], blue["id"]}


def test_desktop_history_shortcuts(production_browser_session):
    backend, origin, artifacts = production_browser_session
    artifacts = artifacts / "desktop-history"
    artifacts.mkdir(parents=True, exist_ok=True)
    name = "Desktop keyboard history"
    project = backend.project(name)
    model = project.mutate(
        "POST",
        "/scene-objects",
        201,
        json={"primitive": '{"type":"cube","color":"#fa12f1"}', "scale": [2, 2, 2]},
    ).json()["id"]
    project.mutate("PATCH", f"/scene-objects/{model}", 200, json={"visible": False})
    history = project.get("/scene-history").json()
    wait_for_project(origin, project)
    config = {
        "url": f"{origin}/projects/{project.id}",
        "backend": backend.url,
        "project": project.id,
        "name": name,
        "model": model,
        "revision": history["revision"],
        "entry": history["undo"][0]["id"],
        "artifacts": str(artifacts),
    }
    with (artifacts / "browser.log").open("w") as log:
        result = subprocess.run(
            ["node", "scripts/scene-history-shortcuts-browser.mjs"],
            cwd=ROOT / "frontend",
            env={
                **os.environ,
                "CP491_FIXTURE": json.dumps(config),
                "CP491_EDITOR_TOKEN": backend.token,
            },
            check=False,
            timeout=120,
            stdout=log,
            stderr=subprocess.STDOUT,
        )
    output = (artifacts / "browser.log").read_text()
    assert result.returncode == 0, output
    print(output.strip())
    final = project.get("/scene-history")
    assert final.json()["revision"] == history["revision"] + 8
    assert final.json()["undo"] == history["undo"] and not final.json()["redo"]
    actual = project.get("/scene-objects")
    assert actual.headers["etag"] == final.headers["etag"]
    assert next(obj for obj in actual.json() if obj["id"] == model)["visible"] is False


def test_duplicate_project_menu_recovery_and_saved_playback(production_browser_session):
    backend, origin, artifacts = production_browser_session
    artifacts = artifacts / "project-duplicate"
    artifacts.mkdir(parents=True, exist_ok=True)
    source = backend.project("Project actions: saved playback")
    objects = "/scene-objects"
    measurements = "/distance-measurements"
    compiled = "/trajectory/compiled"

    def asset(rgb):
        library = upload(backend, triangle(rgb), "glb")
        return {
            "library_asset_id": library["id"],
            "library_asset_file_id": library["primary_file_id"],
        }

    def place(name, position, file):
        id_ = source.mutate("POST", objects, 201, json={"position": position, **file}).json()["id"]
        source.mutate("PATCH", f"{objects}/{id_}", json={"name": name})
        return id_

    def group(name, *ids):
        return source.mutate(
            "POST", objects + "/group", 201, json={"name": name, "object_ids": ids}
        ).json()["id"]

    shared = asset([1, 0.012, 0.012])
    left = place("Animated red", [-1.25, 0, 0], shared)
    right = place("Static red, same file", [1.25, 0, 0], shared)
    blue = place("Blue outer sibling", [0, -0.5, 0], asset([0.012, 0.012, 1]))
    place("Independent green witness", [0, 0.75, 0], asset([0.012, 1, 0.012]))
    inner = group("Inner shared placements", left, right)
    outer = group("Outer visibility gate", inner, blue)
    distance = source.mutate(
        "POST",
        measurements,
        201,
        json={"start": [-1.25, -1.05, 0], "end": [1.25, -1.05, 0], "tint": "#ff00ff"},
    ).json()
    curve = "browser-camera-slide"
    source.mutate(
        "PUT",
        "/trajectory-objects",
        json={
            "trajectory_objects": [
                {
                    "id": curve,
                    "name": "Authored camera slide",
                    "segments": [
                        {
                            "p0": [0, 0, 6],
                            "p1": [0.2, 0, 6],
                            "p2": [0.4, 0, 6],
                            "p3": [0.6, 0, 6],
                        }
                    ],
                }
            ]
        },
    )

    def camera_key(time, u):
        return {
            "id": f"position-{time}",
            "time_seconds": time,
            "value": {"kind": "trajectory", "trajectory_id": curve, "u": u},
        }

    def hide(kind, id_, time):
        return {
            "property": "visible",
            "target": {"kind": kind, "id": id_},
            "keys": [{"id": f"hide-{kind}", "time_seconds": time, "value": False}],
        }

    target = {"kind": "placement", "id": left}
    source.mutate(
        "PATCH",
        "/timeline",
        json={
            "duration_seconds": 7,
            "camera_progress": None,
            "camera_position": {
                "kind": "camera_position",
                "keys": [camera_key(0, 0), camera_key(4, 0), camera_key(5, 1)],
            },
            "camera_orientation": {
                "kind": "camera_orientation",
                "keys": [
                    {
                        "id": "facing",
                        "time_seconds": 0,
                        "value": {"kind": "quaternion", "quaternion": [0, 0, 0, 1]},
                    }
                ],
            },
            "camera_fov": {
                "kind": "camera_fov",
                "keys": [{"id": "lens", "time_seconds": 0, "fov_degrees": 40}],
            },
            "fade_in_tracks": [
                {"kind": "fade_in", "target": target, "start_seconds": 1, "duration_seconds": 1}
            ],
            "drop_in_tracks": [
                {
                    "kind": "drop_in",
                    "target": target,
                    "start_seconds": 2,
                    "duration_seconds": 1.5,
                    "distance_metres": 1,
                }
            ],
            "visibility_tracks": [
                hide("placement", left, 5.25),
                hide("group", outer, 5.5),
                hide("distance_measurement", distance["id"], 6),
            ],
        },
    )
    before = source.get().json()
    snapshot = {path: source.get(path).json() for path in (objects, measurements, compiled)}
    projects_before = {row["id"] for row in backend.request("GET", "/api/v1/projects").json()}
    wait_for_project(origin, source)
    config = {"origin": origin, "source": before, "artifacts": str(artifacts)}
    with (artifacts / "browser.log").open("w") as log:
        result = subprocess.run(
            ["node", "scripts/project-duplicate-browser.mjs"],
            cwd=ROOT / "frontend",
            env={
                **os.environ,
                "CP491_FIXTURE": json.dumps(config),
                "CP491_EDITOR_TOKEN": backend.token,
            },
            check=False,
            timeout=170,
            stdout=log,
            stderr=subprocess.STDOUT,
        )
    output = (artifacts / "browser.log").read_text()
    assert result.returncode == 0, output
    print(output.strip())
    copies = [
        row
        for row in backend.request("GET", "/api/v1/projects").json()
        if row["id"] not in projects_before
    ]
    (copy,) = copies
    assert copy["name"] == before["name"] + " (copy)"
    duplicate = Project(backend, copy["id"])
    originals = {row["name"]: row for row in snapshot[objects]}
    cloned = {row["name"]: row for row in duplicate.get(objects).json()}
    assert cloned.keys() == originals.keys()
    ids = {row["id"]: cloned[name]["id"] for name, row in originals.items()}
    assert ids.keys().isdisjoint(ids.values())
    for name, row in originals.items():
        assert cloned[name]["parent_id"] == ids.get(row["parent_id"])
        assert cloned[name]["library_asset_id"] == row["library_asset_id"]
        assert cloned[name]["library_asset_file_id"] == row["library_asset_file_id"]
    (cloned_distance,) = duplicate.get(measurements).json()
    assert cloned_distance["id"] != distance["id"]
    assert cloned_distance == {
        **distance,
        "id": cloned_distance["id"],
        "project_id": copy["id"],
    }
    for path, saved in snapshot.items():
        assert source.get(path).json() == saved
    assert source.get().json() == before
