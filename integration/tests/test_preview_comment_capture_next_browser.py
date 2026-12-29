"""Capture a fresh preview-origin comment on the compiled Next project route."""

import json
import os
import socket
import subprocess
import time
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4

import pytest
from conftest import ROOT
from glb_fixtures import triangle
from production_browser import production_browser_session as production_browser_session
from production_browser import wait_for_project
from test_comment_threads import CREATE, comment_counts, note, pin_thread
from test_library import upload

FRONTEND = ROOT / "frontend"
SHARED_IMAGE = os.environ.get("CP491_RUN") == "1"


@contextmanager
def start_local_build(backend_url, output):
    assert (FRONTEND / ".next/BUILD_ID").is_file(), "Requires the hosted production build"
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    with (output / "next.log").open("w") as log:
        server = subprocess.Popen(
            [
                "node",
                "node_modules/next/dist/bin/next",
                "start",
                "-H",
                "127.0.0.1",
                "-p",
                str(port),
            ],
            cwd=FRONTEND,
            env={
                **os.environ,
                "NEXT_TELEMETRY_DISABLED": "1",
                "CAMERA_PATH_BACKEND_URL": backend_url,
            },
            stdout=log,
            stderr=subprocess.STDOUT,
        )
        try:
            deadline = time.monotonic() + 30
            while server.poll() is None and time.monotonic() < deadline:
                try:
                    with socket.create_connection(("127.0.0.1", port), timeout=1):
                        break
                except OSError:
                    time.sleep(0.1)
            else:
                pytest.fail(f"Production Next did not start: {log.name}")
            yield f"http://127.0.0.1:{port}"
        finally:
            server.terminate()
            try:
                server.wait(timeout=10)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait(timeout=5)


@pytest.fixture
def preview_capture_target(request):
    case = request.node.callspec.id
    if SHARED_IMAGE:
        editor, origin, artifacts = request.getfixturevalue("production_browser_session")
        output = artifacts / "preview-comment-capture" / case
        output.mkdir(parents=True, exist_ok=True)
        yield editor, origin, output
        return
    editor = request.getfixturevalue("editor")
    output = (
        Path(os.environ.get("CP_NEXT_COMMENT_CAPTURE_ARTIFACTS", editor.directory))
        / f"preview-{case}"
    )
    output.mkdir(parents=True, exist_ok=True)
    with start_local_build(editor.url, output) as origin:
        yield editor, origin, output


@pytest.mark.skipif(
    not SHARED_IMAGE and os.environ.get("CP_TEST_NEXT_COMMENT_CAPTURE") != "1",
    reason="requires the compiled Next frontend and Chromium",
)
@pytest.mark.parametrize(
    ("send_count", "held"),
    [
        pytest.param(0, False, id="before-send"),
        pytest.param(3, False, id="after-text-sends"),
        pytest.param(1, True, id="held-post-send"),
    ],
)
def test_preview_comment_capture_in_next(preview_capture_target, send_count, held, request):
    editor, origin, output = preview_capture_target
    project = editor.project("Synthetic After screenshot")
    saved_model = project.mutate(
        "POST",
        "/scene-objects",
        201,
        json={
            "position": [-1.25, 0, 0],
            "primitive": json.dumps({"type": "cube", "color": "#166af2"}),
        },
    ).json()
    asset = upload(editor, triangle(1.0, [0.02, 0.94, 0.03, 1]), "glb")
    source = project.mutate(
        "POST",
        CREATE,
        201,
        json=note("Proposal source", position=[-1.3, 0.3, 0.5], scene_object_id=saved_model["id"]),
    ).json()["pin"]
    proposal_object = str(uuid4())
    draft = project.mutate(
        "POST",
        "/comment-scene-diffs",
        201,
        json={
            "pin_ids": [source["id"]],
            "operations": [
                {
                    "op": "create_model",
                    "object_id": proposal_object,
                    "data": {
                        "name": "Proposal-only triangle",
                        "position": [0.7, 0, 0.2],
                        "asset": {"asset_id": asset["id"], "file_id": asset["primary_file_id"]},
                    },
                },
            ],
        },
    ).json()
    scene = project.get("/scene-objects")
    metadata = project.get()
    route = project.get("/trajectory/compiled")
    revision = metadata.json()["revision"]
    assert (
        scene.headers["etag"]
        == metadata.headers["etag"]
        == route.headers["etag"]
        == f'"{revision}"'
    )
    assert not route.json()["position_segments"] and not route.json().get("timeline")
    counts = comment_counts(editor)
    wait_for_project(origin, project)
    log_path = output / "browser.log"
    browser_path = output / "browser.json"
    with log_path.open("w") as log:
        try:
            browser_exit = subprocess.run(
                ["node", "scripts/preview-comment-capture-next-browser.mjs"],
                cwd=FRONTEND,
                env={
                    **os.environ,
                    "CP_NEXT_PREVIEW_CAPTURE_TOKEN": editor.token,
                    "CP_NEXT_PREVIEW_CAPTURE_CONFIG": json.dumps(
                        {
                            "origin": origin,
                            "project": project.id,
                            "source": source["id"],
                            "proposal": draft["proposal_id"],
                            "proposalObject": proposal_object,
                            "proposalRevision": draft["revision"],
                            "sceneRevision": revision,
                            "sendCount": send_count,
                            "held": held,
                            "output": str(output),
                        }
                    ),
                },
                check=False,
                timeout=120,
                stdout=log,
                stderr=subprocess.STDOUT,
            ).returncode
        except subprocess.TimeoutExpired:
            browser_exit = "timed out after 120 seconds"

    browser_log = log_path.read_text()
    browser_report = browser_path.read_text() if browser_path.is_file() else ""
    request.node.add_report_section("call", "browser.log", browser_log)
    request.node.add_report_section("call", "browser.json", browser_report)

    # Read the durable state directly even if Chromium stopped before reaching
    # the PATCH. Show the first browser error as well as the independent result.
    expected_counts = tuple(n + send_count for n in counts)
    actual_counts = comment_counts(editor)
    current = project.get("/scene-objects")
    current_metadata = project.get()
    current_route = project.get("/trajectory/compiled")
    final_revision = revision + send_count + int(held)
    readback = json.dumps(
        {
            "countsBefore": counts,
            "countsAfter": actual_counts,
            "expectedCounts": expected_counts,
            "expectedEtag": f'"{final_revision}"',
            "sceneEtag": current.headers.get("etag"),
            "metadataEtag": current_metadata.headers.get("etag"),
            "metadataName": current_metadata.json()["name"],
            "metadataRevision": current_metadata.json()["revision"],
            "trajectoryEtag": current_route.headers.get("etag"),
        }
    )
    (output / "readback.json").write_text(readback + "\n")
    request.node.add_report_section("call", "independent readback", readback)
    assert browser_exit == 0, browser_log
    assert browser_report, "The browser did not record its capture receipt"
    report = json.loads(browser_report)
    assert report["violations"] == []
    assert actual_counts == expected_counts
    assert (
        len(report["writes"])
        == len(set(report["writes"]))
        == len(report["completed"])
        == send_count
    )
    for n, saved in enumerate(report["completed"], 1):
        assert saved["etag"] == f'"{revision + n}"'
        # The next native placement is the post-Send settlement witness.
        ready = report["placements"][n]["readyAtClick"]
        confirmation = ready["confirmation"]
        discovery = json.loads(ready["identity"])
        assert confirmation["first"] < confirmation["second"]
        assert (
            ready["revision"]
            == confirmation["revision"]
            == discovery["scene_revision"]
            == revision + n
        )
        (entry,) = discovery["proposals"]
        assert entry["proposal_id"] == draft["proposal_id"]
        assert entry["revision"] == draft["revision"]
        peers = {source["id"], *(item["pin"] for item in report["completed"][:n])}
        assert peers <= set(entry["pin_ids"])
        thread = project.get(pin_thread(saved["pin"])).json()
        assert thread["pin"]["preview_proposal_id"] == draft["proposal_id"]
        assert thread["pin"]["scene_object_id"] == saved_model["id"]
        (message,) = thread["messages"]
        assert message["id"] == saved["message"]
        assert message["text"] == f"Preview text-only Send {n}"
        assert message["annotation"] is None
        assert project.get(pin_thread(saved["pin"]) + "/scene-diff").json() == draft
    assert current.json() == scene.json()
    assert current.headers["etag"] == f'"{final_revision}"'
    assert current_metadata.headers["etag"] == current.headers["etag"]
    assert current_metadata.json()["revision"] == final_revision
    assert current_metadata.json()["name"] == (
        "Synthetic revision advance" if held else metadata.json()["name"]
    )
    assert current_route.headers["etag"] == current.headers["etag"]
    assert {k: v for k, v in current_route.json().items() if k != "revision"} == {
        k: v for k, v in route.json().items() if k != "revision"
    }
    assert project.get(pin_thread(source["id"]) + "/scene-diff").json() == draft
    cameras = report["cameras"]
    assert [camera["phase"] for camera in cameras] == (
        ["current-held", "stale-held", "fresh-retry"] if held else ["settled"]
    )
    for camera in cameras:
        assert camera["writesBefore"] == camera["writesAfter"] == send_count
        assert camera["draftPreserved"]
        if camera["phase"] == "stale-held":
            assert camera["mode"] == "comparison-admission-refused" and camera["raster"] is None
        else:
            assert camera["mode"] == "queued-comparison"
            assert camera["live"]["green"] >= 18 and camera["live"]["blue"] >= 18
            assert camera["raster"]["green"] >= 18 and camera["raster"]["blue"] >= 18
    if held:
        current_hold, advance, announcement, stale_hold, released = report["phases"]
        assert [phase["label"] for phase in report["phases"]] == [
            "current-read-held",
            "independent-advance",
            "project-revision-event",
            "stale-read-held",
            "stale-read-released",
        ]
        assert current_hold["revision"] == revision + 1
        assert advance["status"] == 200 and advance["name"] == current_metadata.json()["name"]
        assert (
            advance["etag"]
            == stale_hold["sceneEtag"]
            == stale_hold["metadataEtag"]
            == f'"{final_revision}"'
        )
        assert advance["revision"] == announcement["revision"] == final_revision
        assert stale_hold["revision"] == released["revision"] == final_revision
        assert (
            current_hold["requestId"]
            < stale_hold["requestId"]
            == released["requestId"]
            < released["confirmationRequestId"]
        )
        for gate, camera in zip((current_hold, stale_hold), cameras, strict=False):
            assert gate["proposalRevision"] == draft["revision"] and gate["includesCommittedPin"]
            assert camera["heldAtClick"] == camera["heldAtResult"] == gate["requestId"]
