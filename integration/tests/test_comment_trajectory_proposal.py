"""Whole trajectory and inert pass definitions through the real proposal API."""

import json
import os
import sqlite3
import subprocess
from contextlib import closing
from uuid import uuid4

import pytest
from conftest import ROOT
from test_comment_scene_anchors import create_anchor
from test_comment_scene_diff import add_model, new_diff, replace
from test_comment_scene_groups import group
from test_comment_threads import CREATE, note, pin_thread


def anchors(project, *, z=0):
    return [
        project.mutate(
            "POST", "/anchors", 201, json={"label": f"A{x}", "surface_position": [x, 1, z]}
        ).json()["id"]
        for x in (-3, 3)
    ]


def trajectory(anchor_ids, *, segment_id=None):
    return {
        "op": "set_trajectory",
        "segments": [
            {"id": segment_id or str(uuid4()), "kind": "spline", "anchor_ids": anchor_ids}
        ],
    }


def pipeline(project_id, *, job_id=None, mode="create", prompt="A blue cube"):
    return {
        "op": "set_pipeline_draft",
        "mode": mode,
        "job_id": job_id or str(uuid4()),
        "definition": {
            "project_id": project_id,
            "passes": [
                {"id": "image", "type": "generate_image", "input": {"prompt": prompt}},
                {
                    "id": "model",
                    "type": "generate_3dgs",
                    "input": {"image": {"$ref": "image.image"}},
                },
            ],
        },
    }


def assert_no_attempts(editor):
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db:
        assert db.execute("SELECT count(*) FROM inference_attempts").fetchone() == (0,)


@pytest.mark.parametrize("existing", [False, True])
def test_trajectory_and_pipeline_are_inert_until_exact_apply(editor, existing):
    project = editor.project()
    route = trajectory(anchors(project))
    job = pipeline(project.id)
    saved_job = None
    if existing:
        project.mutate("POST", "/segments/spline", 201, json={"anchor_ids": anchors(project, z=3)})
        saved_job = editor.request(
            "POST",
            "/api/v1/jobs",
            201,
            json={"definition": pipeline(project.id, prompt="Saved input")["definition"]},
        ).json()
        job.update(job_id=saved_job["id"], mode="replace")
    diff = new_diff(project)
    before = project.get("/trajectory/compiled")
    before_jobs = editor.request("GET", "/api/v1/jobs").json()
    draft = replace(editor, project, diff, route, job).json()
    assert project.get(diff).json() == draft
    projection = draft["camera_projection"]
    assert projection["trajectory"]["before"] == before.json()
    assert projection["trajectory"]["after"]["position_segments"][0]["p0"] == [-3, 1, 0]
    assert projection["pipeline"]["before"] == (
        {
            "job_id": saved_job["id"],
            "name": saved_job["name"],
            "definition": saved_job["definition"],
        }
        if saved_job
        else None
    )
    assert projection["pipeline"]["after"]["definition"]["passes"] == job["definition"]["passes"]
    assert project.get("/trajectory/compiled").content == before.content
    assert editor.request("GET", "/api/v1/jobs").json() == before_jobs
    guest = editor.request("GET", project.path + "/public-comment-scene-diffs", auth=False).json()
    assert guest["proposals"] == []

    project.mutate("PATCH", "", json={"name": "Advanced project revision"})
    editor.request(
        "POST",
        project.path + diff + "/apply",
        409,
        headers={"If-Match": before.headers["etag"]},
        json={"revision": 1},
    )
    assert project.get("/trajectory").json()["segments"] != route["segments"]
    assert editor.request("GET", "/api/v1/jobs").json() == before_jobs
    current = project.get(diff).json()["camera_projection"]
    assert current["scene_revision"] > projection["scene_revision"]
    applied = project.mutate("POST", diff + "/apply", json={"revision": 1}).json()
    assert applied["applied_scene_revision"] == current["scene_revision"] + 1
    assert project.get(diff).json()["receipt"] == applied
    compiled = project.get("/trajectory/compiled").json()
    assert compiled == {
        **current["trajectory"]["after"],
        "revision": applied["applied_scene_revision"],
    }
    saved = editor.request("GET", f"/api/v1/jobs/{job['job_id']}").json()
    assert saved["status"] == "draft" and saved["started_at"] is None and saved["assets"] == []
    assert saved["definition"] == current["pipeline"]["after"]["definition"]
    assert saved["execution"]["asset_bindings"] == {}
    assert all(state["status"] == "pending" for state in saved["execution"]["passes"].values())
    assert_no_attempts(editor)


def test_trajectory_and_pipeline_conflicts_leave_all_resources_unchanged(editor):
    project = editor.project()
    diff = new_diff(project)
    route = trajectory(anchors(project))
    job = pipeline(project.id)
    box = add_model(str(uuid4()))
    missing = {"op": "delete_model", "object_id": str(uuid4())}
    editor.request(
        "PUT",
        project.path + diff,
        409,
        json={"revision": 0, "operations": [trajectory([str(uuid4()), str(uuid4())]), job]},
    )
    draft = replace(editor, project, diff, route, job, box, missing).json()
    canonical = project.get("/scene-objects")
    project.mutate("POST", diff + "/apply", 409, json={"revision": 1})
    assert project.get(diff).json() == draft
    assert project.get("/scene-objects").headers["etag"] == canonical.headers["etag"]
    assert project.get("/scene-objects").content == canonical.content
    assert project.get("/trajectory").json() == {"segments": []}
    editor.request("GET", f"/api/v1/jobs/{job['job_id']}", 404)
    assert_no_attempts(editor)


def test_pipeline_definition_change_fences_apply_without_a_project_revision(editor):
    project = editor.project()
    diff = new_diff(project)
    route = trajectory(anchors(project))
    canonical = project.get("/trajectory/compiled")
    new = pipeline(project.id, prompt="Current saved settings")
    target = editor.request(
        "POST", "/api/v1/jobs", 201, json={"definition": new["definition"]}
    ).json()
    job_url = f"/api/v1/jobs/{target['id']}"
    command = pipeline(project.id, job_id=target["id"], mode="replace")
    body = {"revision": 0, "operations": [route, command]}
    editor.request(
        "PUT",
        project.path + diff,
        422,
        json={
            **body,
            "operations": [route, {**command, "execution": {"passes": {}}}],
        },
    )
    other_project = editor.project()
    foreign_job = pipeline(other_project.id)
    foreign_job = editor.request(
        "POST", "/api/v1/jobs", 201, json={"definition": foreign_job["definition"]}
    ).json()
    editor.request(
        "PUT",
        project.path + diff,
        409,
        json={
            **body,
            "operations": [route, {**command, "job_id": foreign_job["id"]}],
        },
    )
    editor.request("PUT", project.path + diff, 200, json=body)
    changed = pipeline(project.id, prompt="Edited independently")
    editor.request("PUT", job_url + "/definition", json=changed["definition"])
    assert project.get(diff).json()["camera_projection"] is None
    assert project.get("/trajectory/compiled").headers["etag"] == canonical.headers["etag"]
    project.mutate("POST", diff + "/apply", 409, json={"revision": 1})
    assert project.get("/trajectory/compiled").content == canonical.content
    assert (
        editor.request("GET", job_url).json()["definition"]["passes"]
        == changed["definition"]["passes"]
    )
    assert project.get(diff).json()["state"] == "draft"
    assert_no_attempts(editor)


def test_route_only_is_public_and_saved_anchor_change_blocks_apply(editor):
    project = editor.project()
    diff = new_diff(project)
    saved_anchors = anchors(project)
    editor.request(
        "PUT",
        project.path + diff,
        422,
        json={
            "revision": 0,
            "operations": [{"op": "set_trajectory", "segments": []}],
        },
    )
    draft = replace(editor, project, diff, trajectory(saved_anchors)).json()
    public = editor.request("GET", project.path + "/public-comment-scene-diffs", auth=False).json()
    assert [item["camera_projection"] for item in public["proposals"]] == [
        draft["camera_projection"]
    ]
    project.mutate("PATCH", f"/anchors/{saved_anchors[0]}", json={"lift": 1})
    assert project.get(diff).json()["camera_projection"] is None
    project.mutate("POST", diff + "/apply", 409, json={"revision": 1})
    assert project.get("/trajectory").json() == {"segments": []}


def test_camera_anchor_and_group_apply_commit_once_or_roll_back_together(editor):
    project = editor.project()
    route = trajectory(anchors(project))
    job = pipeline(project.id)
    diff = new_diff(project)
    saved = {
        path: project.get(path) for path in ("/anchors", "/scene-objects", "/trajectory/compiled")
    }
    first, second, container = (str(uuid4()) for _ in range(3))
    anchor = create_anchor({"label": "Mixed anchor", "surface_position": [1, 0, 1]})
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db, db:
        db.execute("""CREATE TRIGGER reject_mixed_anchor BEFORE INSERT ON anchors
            BEGIN SELECT RAISE(ABORT, 'unexpected mixed anchor insert'); END""")
    draft = replace(
        editor,
        project,
        diff,
        route,
        job,
        add_model(first),
        anchor,
        add_model(second),
        group(container, first, second),
    ).json()
    assert (
        draft["camera_projection"]["trajectory"]["before"] == saved["/trajectory/compiled"].json()
    )
    assert {row["id"] for row in draft["projection"]["upserts"]} == {first, second, container}
    assert (
        editor.request("GET", project.path + "/public-comment-scene-diffs", auth=False).json()[
            "proposals"
        ]
        == []
    )

    # Publication did not insert the anchor. At Apply this late database failure
    # also rolls back the prepared route, inert job and earlier placement.
    project.mutate("POST", diff + "/apply", 500, json={"revision": 1})
    for path, before in saved.items():
        after = project.get(path)
        assert (after.content, after.headers["etag"]) == (before.content, before.headers["etag"])
    assert project.get(diff).json() == draft
    job_url = f"/api/v1/jobs/{job['job_id']}"
    editor.request("GET", job_url, 404)
    assert_no_attempts(editor)

    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db, db:
        db.execute("DROP TRIGGER reject_mixed_anchor")
    applied = project.mutate("POST", diff + "/apply", json={"revision": 1})
    revision = int(saved["/anchors"].headers["etag"].strip('"')) + 1
    assert applied.json()["applied_scene_revision"] == revision
    assert project.get(diff).json()["receipt"] == applied.json()
    scene, markers, compiled = (
        project.get(path) for path in ("/scene-objects", "/anchors", "/trajectory/compiled")
    )
    assert {result.headers["etag"] for result in (applied, scene, markers, compiled)} == {
        f'"{revision}"'
    }
    assert {row["id"]: row["parent_id"] for row in scene.json()} == {
        first: container,
        second: container,
        container: None,
    }
    assert {row["label"] for row in markers.json()} == {"A-3", "A3", "Mixed anchor"}
    assert compiled.json() == {
        **draft["camera_projection"]["trajectory"]["after"],
        "revision": revision,
    }
    saved_job = editor.request("GET", job_url).json()
    assert saved_job["status"] == "draft" and saved_job["assets"] == []
    assert saved_job["definition"] == draft["camera_projection"]["pipeline"]["after"]["definition"]
    assert_no_attempts(editor)


@pytest.mark.skipif(os.environ.get("CP_TEST_TRAJECTORY_PREVIEW") != "1", reason="requires Chromium")
@pytest.mark.parametrize(
    ("case", "layout"),
    [
        ("empty", "desktop"),
        ("saved", "desktop"),
        ("mixed", "desktop"),
        ("stale", "desktop"),
        ("split", "desktop"),
        ("superseded", "desktop"),
        ("submission", "desktop"),
        ("submission-mixed", "desktop"),
        ("submission-owner", "desktop"),
        ("submission-lease", "desktop"),
        ("pipeline-lag", "desktop"),
        ("draft-held", "desktop"),
        ("saved", "mobile"),
        ("empty", "mobile"),
    ],
)
def test_trajectory_proposal_browser(editor, case, layout):
    capture = os.environ.get("CP_TRAJECTORY_CAPTURE_DIR")
    pipeline_only = case == "pipeline-lag"
    mixed = case in {"mixed", "submission-mixed"}
    mixed_submission = case == "submission-mixed"
    if capture and case == "draft-held":
        pytest.skip("draft-held verifies a real Apply, not publication captures")
    if capture and (
        case in {"split", "superseded", "pipeline-lag", "mixed"} or case.startswith("submission")
    ):
        pytest.skip("held-response cases advance the disposable project outside the browser")
    project = editor.project("Synthetic camera route comparison")
    routes = [] if pipeline_only else [trajectory(anchors(project))]
    title = "Review the camera route"
    job = pipeline(project.id, prompt="Proposed input for a blue camera scene")
    if case not in {"empty", "draft-held"}:
        project.mutate("POST", "/segments/spline", 201, json={"anchor_ids": anchors(project, z=4)})
        previous_job = pipeline(project.id, prompt="Saved baseline input")
        baseline = editor.request(
            "POST", "/api/v1/jobs", 201, json={"definition": previous_job["definition"]}
        ).json()
        job.update(job_id=baseline["id"], mode="replace")

    def cube(position, color):
        return project.mutate(
            "POST",
            "/scene-objects",
            201,
            json={"primitive": json.dumps({"type": "cube", "color": color}), "position": position},
        ).json()["id"]

    independent = cube([-2.5, 0.6, -2.5], "#299c7c")
    cube([4, 1, 0], "#2777ab")
    cube([4.3, 0.4, -1.6], "#c96d3c")
    held_anchor = None
    if mixed_submission:
        held_anchor = project.mutate(
            "POST",
            "/anchors",
            201,
            json={"label": "Held anchor", "surface_position": [-2, 1, 1], "lift": 1.5},
        ).json()
    if case in {"saved", "superseded", "mixed"}:
        cube([4, 1, 4], "#a979d7" if layout == "mobile" else "#df304a")
    main_pin = project.mutate(
        "POST", CREATE, 201, json=note(title, position=[2.5, 0.3, -1])
    ).json()["pin"]["id"]
    diff = pin_thread(main_pin) + "/scene-diff"
    other = new_diff(project)
    # Leave canvases clear of the DOM button at the stem probes.
    probe_lift = {"lift": 1.5} if mixed_submission else {}
    independent_anchors = (
        [create_anchor({"label": "Peer anchor", "surface_position": [-1, 1, 0], **probe_lift})]
        if mixed
        else []
    )
    selected_anchors = (
        [create_anchor({"label": "Selected anchor", "surface_position": [1, 1, 0], **probe_lift})]
        if mixed
        else []
    )
    other_draft = replace(
        editor,
        project,
        other,
        {
            "op": "update_model",
            "object_id": independent,
            "changes": {"position": [-1.5, 0.6, -2.5]},
        },
        *independent_anchors,
    ).json()
    canonical = project.get("/scene-objects")
    before_route = project.get("/trajectory").content
    before_compiled = project.get("/trajectory/compiled").json() if pipeline_only else None
    before_jobs = editor.request("GET", "/api/v1/jobs").json()
    before_anchors = project.get("/anchors").json() if mixed else None
    draft = replace(editor, project, diff, *routes, job, *selected_anchors).json()
    reviewed = draft["camera_projection"]
    assert project.get("/scene-objects").headers["etag"] == canonical.headers["etag"]
    assert project.get("/trajectory").content == before_route
    assert editor.request("GET", "/api/v1/jobs").json() == before_jobs
    next_project = (
        editor.project("Synthetic navigation target")
        if layout == "mobile" and case == "saved"
        else None
    )
    config = {
        "project": project.id,
        "backend": editor.url,
        "title": title,
        "pin": main_pin,
        "trajectoryCase": case,
        "proposalId": draft["proposal_id"],
        "layout": layout,
        "nextProject": next_project.id if next_project else None,
        "applyPath": project.path + diff + "/apply",
        "etag": canonical.headers["etag"],
        "independent": independent,
        "independentX": -1.5,
        "heldAnchor": held_anchor,
        "capture": capture,
    }
    subprocess.run(
        ["node", "scripts/scene-review-http-browser.mjs"],
        cwd=ROOT / "frontend",
        check=True,
        timeout=160,
        env={
            **os.environ,
            "CP_REVIEW_HTTP_TOKEN": editor.token,
            "CP_REVIEW_HTTP_CONFIG": json.dumps(config),
        },
    )
    assert project.get(other).json() == other_draft
    assert project.get("/scene-objects").content == canonical.content
    if case in {"stale", "split"} or capture or layout == "mobile":
        assert project.get("/trajectory").content == before_route
        assert editor.request("GET", "/api/v1/jobs").json() == before_jobs
        assert project.get(diff).json()["state"] == "draft"
        assert_no_attempts(editor)
        return
    receipt = project.get(diff).json()["receipt"]
    assert receipt["applied_scene_revision"] == reviewed["scene_revision"] + 1 + pipeline_only
    if pipeline_only:
        assert project.get("/trajectory").content == before_route
    assert project.get("/trajectory/compiled").json() == {
        **(before_compiled if pipeline_only else reviewed["trajectory"]["after"]),
        "revision": receipt["applied_scene_revision"]
        + (case in {"superseded", "submission", "mixed", "submission-mixed"}),
    }
    if mixed:
        saved = project.get("/anchors").json()
        assert len(saved) == len(before_anchors) + 1
        [selected] = [row for row in saved if row["label"] == "Selected anchor"]
        assert selected["surface_position"] == [1, 1, 0]
        assert [row for row in saved if row != selected] == before_anchors
    committed = editor.request("GET", f"/api/v1/jobs/{job['job_id']}").json()
    assert committed["definition"] == reviewed["pipeline"]["after"]["definition"]
    assert committed["status"] == "draft" and committed["assets"] == []
    assert_no_attempts(editor)
