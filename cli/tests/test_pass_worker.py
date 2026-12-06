import asyncio
import hashlib
import json
from contextlib import asynccontextmanager
from uuid import uuid4

import httpx
import pytest
from camera_path_job_worker.comfy import ComfyRunner
from camera_path_job_worker.pass_jobs import run_pass_job
from camera_path_job_worker.worker import InferenceConnection
from PIL import Image

from camera_path_cli.main import Profile

PROFILE = Profile("dev", "http://127.0.0.1:3000", "http://127.0.0.1:8000/api/v1")


async def test_replace_anchor_refreshes_project_revision_and_retries(tmp_path):
    job_id, attempt_id, project_id, anchor_id = (str(uuid4()) for _ in range(4))
    job = {
        "id": job_id,
        "status": "running",
        "definition": {
            "passes": [
                {"id": "model", "type": "generate_3dgs", "input": {"prompt": "A chair"}},
                {
                    "id": "place",
                    "type": "replace_anchor_with_asset",
                    "input": {
                        "project_id": project_id,
                        "anchor_id": anchor_id,
                        "asset": {"$ref": "model.model"},
                    },
                },
            ]
        },
        "execution": {"passes": {"model": {"status": "succeeded"}, "place": {"status": "pending"}}},
    }
    revisions = []

    def handle(request):
        path = request.url.path
        if request.method == "GET":
            if path == f"/api/v1/jobs/{job_id}":
                return httpx.Response(200, json=job)
            assert path == f"/api/v1/projects/{project_id}"
            return httpx.Response(200, headers={"ETag": f'"{len(revisions) + 1}"'})
        assert json.loads(request.content) == {"attempt_id": attempt_id}
        if path.endswith(("/heartbeat", "/passes/place/start")):
            return httpx.Response(200)
        assert path.endswith("/passes/place/replace-anchor")
        revisions.append(request.headers["If-Match"])
        if len(revisions) == 1:
            return httpx.Response(409, json={"code": "revision_conflict"})
        return httpx.Response(200, json={**job, "status": "succeeded"})

    async with httpx.AsyncClient(
        base_url=PROFILE.api, transport=httpx.MockTransport(handle)
    ) as http:
        connection = InferenceConnection(PROFILE, "worker-token", http, object(), tmp_path)
        await run_pass_job(connection, job_id, attempt_id, tmp_path)

    assert revisions == ['"1"', '"2"']


async def test_restart_keeps_previous_binding_and_reuses_reserved_artifact(tmp_path):
    job_id, attempt_id, original_id, output_id, upload_id = (str(uuid4()) for _ in range(5))
    state = {
        "id": job_id,
        "status": "running",
        "definition": {
            "passes": [
                {"id": "source", "type": "generate_image", "input": {"prompt": "A chair"}},
                {
                    "id": "edit",
                    "type": "edit_image",
                    "input": {"image": {"$ref": "source.image"}, "prompt": "Add snow"},
                },
            ],
        },
        "execution": {
            "passes": {"source": {"status": "succeeded"}, "edit": {"status": "pending"}},
            "asset_bindings": {"source": {"image": [{"asset_id": original_id}]}},
        },
    }
    source = tmp_path / "source.png"
    Image.new("RGB", (24, 24), "black").save(source)
    manifest_attempt = {"attempt_id": attempt_id}
    reservations, uploads, publications = [], [], []
    signed_url = "https://storage.example/image?signature=fake"

    class Models:
        calls = 0

        async def run_comfy(self, kind, prompt, image, directory):
            self.calls += 1
            assert kind == "edit_image"
            assert prompt == "Add snow"
            assert image.read_bytes() == source.read_bytes()
            path = directory / "image.png"
            Image.new("RGB", (24, 24), "white").save(path)
            return path

    async def handle(request):
        path = request.url.path
        assert "/passes/source/" not in path
        if request.method == "PUT":
            assert str(request.url) == signed_url
            assert "Authorization" not in request.headers
            uploads.append(await request.aread())
            if len(uploads) == 1:
                raise asyncio.CancelledError
            return httpx.Response(204)
        if path.endswith("/claim"):
            return httpx.Response(200, json={"type": "pass_job", **manifest_attempt})
        if request.method == "GET":
            if path.endswith(job_id):
                return httpx.Response(200, json=state)
            if path.endswith(original_id):
                return httpx.Response(200, json={"download_url": "https://images.example/source"})
            assert str(request.url) == "https://images.example/source"
            assert "Authorization" not in request.headers
            return httpx.Response(200, content=source.read_bytes())

        body = json.loads(request.content)
        assert body["attempt_id"] == attempt_id
        if path.endswith(("/heartbeat", "/start")):
            return httpx.Response(200, json=state)
        if path.endswith("/uploads"):
            reservations.append(body)
            return httpx.Response(
                200,
                json={
                    "files": [
                        {
                            "file_id": body["files"][0]["file_id"],
                            "upload_id": upload_id,
                            "upload_url": signed_url,
                            "headers": {},
                        }
                    ]
                },
            )
        if path.endswith("/publish"):
            publications.append(body)
            return httpx.Response(200, json={"id": output_id})
        assert path.endswith("/complete")
        assert body["outputs"] == {"image": [{"asset_id": output_id}]}
        return httpx.Response(200, json={**state, "status": "succeeded"})

    models = Models()
    async with httpx.AsyncClient(
        base_url=PROFILE.api, transport=httpx.MockTransport(handle)
    ) as http:
        connection = InferenceConnection(PROFILE, "worker-token", http, models, tmp_path)
        with pytest.raises(asyncio.CancelledError):
            await connection.process({"job_id": job_id})
        await connection.process({"job_id": job_id})

    assert models.calls == 1
    assert len(reservations) == 2 and reservations[0] == reservations[1]
    assert uploads[0] == uploads[1]
    assert reservations[0]["files"][0]["sha256"] == hashlib.sha256(uploads[0]).hexdigest()
    assert publications == [
        {
            **manifest_attempt,
            "name": "edit.png",
            "primary_upload_id": upload_id,
            "upload_ids": [upload_id],
        }
    ]
    assert list(tmp_path.iterdir()) == [source]


@pytest.mark.parametrize("kind", ["generate_image", "edit_image"])
async def test_comfy_releases_upsampler_before_loading_diffusion_model(tmp_path, kind):
    source = tmp_path / "source.png" if kind == "edit_image" else None
    order = []
    active = False
    output = tmp_path / "comfy-output"
    output.mkdir()
    Image.new("RGB", (24, 24), "white").save(output / "rendered.png")

    class Runner(ComfyRunner):
        @asynccontextmanager
        async def execute(self, graph, staged_source, directory):
            nonlocal active
            assert not active
            active = True
            assert staged_source == source
            assert directory == tmp_path
            if "caption" in graph:
                assert "model" not in graph
                assert graph["upsample"]["inputs"]["prompt"] == "A chair in snow"
                order.append("caption")
                yield {"caption": {"text": ["A wooden chair covered in snow."]}}, output
            else:
                assert "upsampler" not in graph
                assert graph["positive"]["inputs"]["text"] == "A wooden chair covered in snow."
                order.append("render")
                yield {"save": {"images": [{"subfolder": "", "filename": "rendered.png"}]}}, output
            active = False

    image = await Runner(tmp_path).run(kind, "A chair in snow", source, tmp_path)
    assert order == ["caption", "render"]
    assert image == tmp_path / "image.png"
    assert image.is_file()
