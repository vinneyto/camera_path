"""Use real device sessions, WebSockets and REST against a disposable backend."""

import hashlib
import json
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

from test_chat_assets import PNG
from test_cli_inference import PLY, WORKERS, attempt_path, pair, register, worker_request
from test_pass_jobs import JOBS, definition, pass_, ref
from websockets.sync.client import connect


def register_pass_worker(backend, bearer):
    worker_request(
        backend,
        bearer,
        "PUT",
        WORKERS + "/worker",
        204,
        json={"schema_version": 1, "capabilities": [], "pass_jobs": True},
    )


def stage(backend, bearer, path, attempt, fmt, content):
    data = {
        **attempt,
        "files": [
            {
                "file_id": "main",
                "format": fmt,
                "size_bytes": len(content),
                "sha256": hashlib.sha256(content).hexdigest(),
            }
        ],
    }
    upload = worker_request(backend, bearer, "POST", path + "/uploads", json=data).json()["files"][
        0
    ]
    worker_request(
        backend, {**bearer, **upload["headers"]}, "PUT", upload["upload_url"], 204, content=content
    )
    return upload["upload_id"]


def manifest(attempt, name, upload_id, **kwargs):
    return {
        **attempt,
        "name": name,
        "primary_upload_id": upload_id,
        "upload_ids": [upload_id],
        **kwargs,
    }


def test_claimed_worker_publishes_assets_and_replaces_only_the_declared_anchor(editor):
    b = editor
    project = b.project()
    anchor = project.mutate(
        "POST", "/anchors", 201, json={"label": "Chair", "surface_position": [0, 0, 0], "lift": 1}
    ).json()
    original_revision = project.get().headers["etag"]
    untouched = project.anchor("Keep")
    plan = definition(
        pass_("image", "generate_image", prompt="A chair"),
        pass_("model", "generate_3dgs", image=ref("image.image")),
        pass_(
            "place",
            "replace_anchor_with_asset",
            project_id=project.id,
            anchor_id=anchor["id"],
            asset=ref("model.model"),
        ),
    )
    job_id = b.request("POST", JOBS, 201, json={"definition": plan}).json()["id"]
    job = f"{JOBS}/{job_id}"
    path = attempt_path(job_id)
    first, second, legacy = pair(b), pair(b), pair(b)
    url = b.url.replace("http:", "ws:", 1) + WORKERS + "/commands"
    register_pass_worker(b, first)
    with connect(url, additional_headers=first, open_timeout=5):
        assert b.request("GET", job).json()["status"] == "draft"
    assert b.request("POST", job + "/start").json()["status"] == "queued"
    b.stop()
    b.start()

    register_pass_worker(b, first)
    register_pass_worker(b, second)
    register(b, legacy)
    expected = {"schema_version": 1, "type": "job.available", "job_id": job_id}
    claim = {"claim_id": str(uuid4())}
    worker_request(b, first, "POST", path + "/claim", 409, json=claim)
    with (
        connect(url, additional_headers=first, open_timeout=5) as one,
        connect(url, additional_headers=second, open_timeout=5) as two,
        connect(url, additional_headers=legacy, open_timeout=5),
    ):
        assert json.loads(one.recv(timeout=5)) == expected
        assert json.loads(two.recv(timeout=5)) == expected
        assert json.loads(one.recv(timeout=5)) == expected  # At-least-once offers.
        worker_request(b, legacy, "POST", path + "/claim", 409, json=claim)

        def compete(bearer):
            return b.client.post(path + "/claim", headers=bearer, json=claim)

        with ThreadPoolExecutor(2) as pool:
            results = list(pool.map(compete, (first, second)))
        assert sorted(response.status_code for response in results) == [200, 409]
        winner, loser = (first, second) if results[0].status_code == 200 else (second, first)
        receipt = worker_request(b, winner, "POST", path + "/claim", json=claim).json()
        assert receipt == next(
            response.json() for response in results if response.status_code == 200
        )
        assert receipt["type"] == "pass_job"
        attempt = {"attempt_id": receipt["attempt_id"]}
        worker_request(b, winner, "POST", path + "/heartbeat", json=attempt)
        assert b.request("GET", job).json()["definition"] == plan
        worker_request(b, loser, "POST", path + "/passes/image/start", 404, json=attempt)
        b.request("POST", job + "/passes/image/start", 409)
        worker_request(
            b,
            winner,
            "POST",
            path + "/fail",
            409,
            json={**attempt, "error": {"code": "fixture", "message": "Wrong endpoint"}},
        )
        image = path + "/passes/image"
        model = path + "/passes/model"
        place = path + "/passes/place"
        worker_request(b, winner, "POST", model + "/start", 409, json=attempt)
        worker_request(b, winner, "POST", image + "/start", json=attempt)
        image_upload = stage(b, winner, image, attempt, "png", PNG)
        image_manifest = manifest(attempt, "Chair.png", image_upload)
        published = worker_request(
            b, winner, "POST", image + "/publish", json=image_manifest
        ).json()
        assert published["status"] == "ready"
        assert b.request("GET", job).json()["execution"]["asset_bindings"] == {}
        assert (
            worker_request(b, winner, "POST", image + "/publish", json=image_manifest).json()["id"]
            == published["id"]
        )
        worker_request(
            b,
            winner,
            "POST",
            image + "/publish",
            409,
            json={**image_manifest, "name": "Different.png"},
        )
        image_refs = [{"asset_id": published["id"]}]
        worker_request(
            b,
            winner,
            "POST",
            image + "/complete",
            json={**attempt, "outputs": {"image": image_refs}},
        )

        worker_request(b, winner, "POST", model + "/start", json=attempt)
        worker_request(b, winner, "POST", model + "/publish", 404, json=image_manifest)
        model_upload = stage(b, winner, model, attempt, "ply", PLY)
        model_manifest = manifest(
            attempt, "Chair", model_upload, bbox={"min": [0, 0, 0], "max": [1, 1, 1]}
        )
        asset = worker_request(b, winner, "POST", model + "/publish", json=model_manifest).json()
        worker_request(
            b,
            winner,
            "POST",
            model + "/complete",
            json={**attempt, "outputs": {"model": [{"asset_id": asset["id"]}]}},
        )

        worker_request(b, winner, "POST", place + "/start", json=attempt)
        worker_request(b, winner, "POST", place + "/replace-anchor", 428, json=attempt)
        worker_request(
            b,
            {**winner, "If-Match": original_revision},
            "POST",
            place + "/replace-anchor",
            409,
            json=attempt,
        )
        headers = {**winner, "If-Match": project.get().headers["etag"]}
        finished = worker_request(
            b, headers, "POST", place + "/replace-anchor", json=attempt
        ).json()
        assert finished["status"] == "succeeded"
        assert (
            worker_request(b, headers, "POST", place + "/replace-anchor", json=attempt).json()
            == finished
        )
        assert (
            finished["execution"]["asset_bindings"]["image"]["image"][0]["asset_id"]
            == published["id"]
        )
        scene = project.get("/scene-objects").json()
        assert len(scene) == 1 and scene[0]["library_asset_id"] == asset["id"]
        assert project.get("/anchors").json()[0]["id"] == untouched["id"]
        worker_request(b, winner, "POST", path + "/heartbeat", 409, json=attempt)


def test_worker_gets_jobs_started_on_an_open_socket_and_can_report_failure(editor):
    b = editor
    bearer = pair(b)
    register_pass_worker(b, bearer)
    url = b.url.replace("http:", "ws:", 1) + WORKERS + "/commands"
    plan = definition(pass_("image", "generate_image", prompt="A chair"))
    job_id = b.request("POST", JOBS, 201, json={"definition": plan}).json()["id"]
    path = attempt_path(job_id)
    with connect(url, additional_headers=bearer, open_timeout=5) as socket:
        b.request("POST", f"{JOBS}/{job_id}/start")
        assert json.loads(socket.recv(timeout=5))["job_id"] == job_id
        claim = worker_request(
            b, bearer, "POST", path + "/claim", json={"claim_id": str(uuid4())}
        ).json()
        attempt = {"attempt_id": claim["attempt_id"]}
        worker_request(b, bearer, "POST", path + "/passes/image/start", json=attempt)
        data = {**attempt, "error": {"code": "no_model", "message": "Fixture model unavailable"}}
        failed = worker_request(b, bearer, "POST", path + "/passes/image/fail", json=data).json()
        assert failed["status"] == "failed"
        assert failed["execution"]["passes"]["image"]["error"] == data["error"]
        assert (
            worker_request(b, bearer, "POST", path + "/passes/image/fail", json=data).json()
            == failed
        )
