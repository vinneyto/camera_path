"""A project chat opens one global job and a worker completes its passes over REST."""

import base64
import json
from uuid import uuid4

PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAMAAAADCAIAAADZSiLoAAAAEUlEQVR4nGP8zwAFTDAGEgsAHVsBBeg3qMUAAAAASUVORK5CYII="
)


def test_project_chat_submits_one_pass_job_and_worker_replaces_anchor(editor):
    from test_cli_inference import PLY, WORKERS, attempt_path, pair, worker_request
    from test_pass_inference import manifest, register_pass_worker, stage
    from test_pass_jobs import JOBS, definition, pass_, ref
    from websockets.sync.client import connect

    b = editor
    p = b.project("Project chat jobs")
    anchor = p.mutate(
        "POST", "/anchors", 201, json={"label": "Chair", "surface_position": [0, 0, 0], "lift": 4}
    ).json()
    plan = definition(
        pass_("image", "generate_image", prompt="A wooden chair"),
        pass_("model", "generate_3dgs", image=ref("image.image")),
        pass_(
            "place",
            "replace_anchor_with_asset",
            project_id=p.id,
            anchor_id=anchor["id"],
            asset=ref("model.model"),
        ),
    )
    b.llm.mode = "scene_tools"
    b.llm.scene_tools = [("submit_job", {"name": "Chair", "definition": plan, "start": True})]
    reply = p.mutate(
        "POST",
        "/chat/messages/stream",
        json={"id": "generate-chair", "message": "Generate a chair and replace the anchor"},
    )
    assert "event: result" in reply.text
    assert "event: error" not in reply.text
    tools = {item["name"] for item in b.llm.requests[0]["tools"]}
    assert "submit_job" in tools
    assert "submit_pipeline" not in tools and "start_image_generation" not in tools
    history = p.get("/chat/messages").json()
    (job_id,) = history[0]["job_ids"]
    assert [job["id"] for job in b.request("GET", JOBS).json()] == [job_id]
    (project_job,) = p.get("/generation-jobs").json()
    assert project_job["id"] == job_id
    assert project_job["status"] == "queued"
    assert p.get("/scene-objects").json() == []
    assert b.request("GET", f"{JOBS}/{job_id}").json()["definition"] == plan
    b.stop()
    b.start()
    assert p.get("/chat/messages").json() == history

    key = pair(b)
    register_pass_worker(b, key)
    path = attempt_path(job_id)
    url = b.url.replace("http:", "ws:", 1) + WORKERS + "/commands"
    with connect(url, additional_headers=key, open_timeout=5) as socket:
        assert json.loads(socket.recv(timeout=5))["job_id"] == job_id
        receipt = worker_request(
            b,
            key,
            "POST",
            path + "/claim",
            json={"claim_id": str(uuid4())},
        ).json()
        attempt = {"attempt_id": receipt["attempt_id"]}
        for pass_id, fmt, data, output in (
            ("image", "png", PNG, "image"),
            ("model", "ply", PLY, "model"),
        ):
            run = path + f"/passes/{pass_id}"
            worker_request(b, key, "POST", run + "/start", json=attempt)
            upload = stage(b, key, run, attempt, fmt, data)
            metadata = {"bbox": {"min": [-1, -2, -1], "max": [1, 2, 1]}} if fmt == "ply" else {}
            saved = worker_request(
                b,
                key,
                "POST",
                run + "/publish",
                json=manifest(attempt, f"Chair.{fmt}", upload, **metadata),
            ).json()
            worker_request(
                b,
                key,
                "POST",
                run + "/complete",
                json={**attempt, "outputs": {output: [{"asset_id": saved["id"]}]}},
            )
        worker_request(b, key, "POST", path + "/passes/place/start", json=attempt)
        revision = worker_request(b, key, "GET", p.path).headers["etag"]
        result = worker_request(
            b,
            {**key, "If-Match": revision},
            "POST",
            path + "/passes/place/replace-anchor",
            json=attempt,
        ).json()

    assert result["status"] == "succeeded"
    assert p.get("/anchors").json() == []
    objects = p.get("/scene-objects").json()
    assert len(objects) == 1 and objects[0]["library_asset_id"] == saved["id"]
    assert (
        result["execution"]["passes"]["place"]["outputs"]["scene_object"]["scene_object_id"]
        == objects[0]["id"]
    )
    assert len(b.request("GET", "/api/v1/library").json()) == 2
    assert p.get("/chat/messages").json() == history


def test_agent_can_publish_an_uploaded_chat_image_without_creating_a_job(editor):
    b = editor
    project = b.project()
    upload = project.mutate(
        "POST",
        "/chat/attachments",
        201,
        json={"name": "Chair.png", "format": "png", "size_bytes": len(PNG)},
    ).json()
    b.request("PUT", upload["upload_url"], 204, content=PNG)
    attachment = project.mutate("POST", f"/chat/attachments/{upload['id']}/complete").json()
    assert b.request("GET", attachment["url"]).content == PNG
    assert b.request("GET", "/api/v1/library").json() == []

    b.llm.mode = "scene_tools"
    b.llm.scene_tools = [("create_library_asset", {"attachment_id": attachment["id"]})]
    project.mutate(
        "POST",
        "/chat/messages",
        json={
            "id": "publish-original",
            "message": "Save this image to the library",
            "attachment_ids": [attachment["id"]],
        },
    )
    (saved,) = b.request("GET", "/api/v1/library").json()
    assert saved["name"] == "Chair.png"
    assert b.llm.requests[0]["input"][0]["content"][1]["type"] == "input_image"
    assert b.request("GET", "/api/v1/jobs").json() == []
