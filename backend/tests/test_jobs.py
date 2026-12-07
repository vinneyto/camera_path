from datetime import UTC, datetime
from io import BytesIO
from uuid import UUID, uuid4

import pytest
from conftest import create_editor_app
from httpx import ASGITransport, AsyncClient
from PIL import Image

from camera_path.config import Settings
from camera_path.persistence.records import JobRecord
from camera_path.services.job_pass_models import (
    PASS_OUTPUTS,
    GenerateImagePass,
    ImageAssetRef,
    Output,
)


@pytest.fixture
async def jobs(tmp_path):
    app = create_editor_app(
        Settings(
            _env_file=None,
            database_url=f"sqlite+aiosqlite:///{tmp_path / 'db.sqlite3'}",
            library_directory=tmp_path / "library",
            message_queue="none",
        )
    )
    await app.state.project_repository.initialize()
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        yield app, client
    await app.state.project_repository.close()


async def test_pass_job_is_persisted_as_a_draft(jobs):
    app, client = jobs
    data = {
        "name": "Wooden chair",
        "definition": {
            "schema_version": 1,
            "passes": [{"id": "chair", "type": "generate_3dgs", "input": {"prompt": "A chair"}}],
        },
    }
    response = await client.post("/api/v1/jobs", json=data)
    assert response.status_code == 201
    job = response.json()
    assert str(UUID(job["id"])) == job["id"]
    assert job["definition"] == data["definition"] and job["name"] == data["name"]
    assert job["status"] == "draft" and job["created_at"] is not None
    assert job["error"] is job["started_at"] is job["completed_at"] is None
    assert job["assets"] == []
    await app.state.project_repository.close()
    assert (await client.get(f"/api/v1/jobs/{job['id']}")).json() == job
    summary = (await client.get("/api/v1/jobs")).json()[0]
    assert summary["name"] == job["name"]
    assert summary["status"] == "draft" and summary["asset_count"] == 0
    assert summary["assets"] == [] and "input" not in summary


async def test_pass_output_can_bind_multiple_assets_when_its_schema_declares_a_list(
    jobs, monkeypatch
):
    _, client = jobs
    monkeypatch.setitem(PASS_OUTPUTS, GenerateImagePass, {"images": Output(ImageAssetRef, True)})
    buffer = BytesIO()
    Image.new("RGB", (2, 2)).save(buffer, format="PNG")
    data = buffer.getvalue()
    refs = []
    for name in ("one.png", "two.png"):
        reserved = await client.post(
            "/api/v1/library/uploads",
            json={"name": name, "format": "png", "size_bytes": len(data)},
        )
        assert reserved.status_code == 201
        item = reserved.json()
        assert (await client.put(item["upload_url"], content=data)).status_code == 204
        assert (await client.post(f"/api/v1/library/{item['id']}/complete")).status_code == 200
        refs.append({"asset_id": item["id"]})

    draft = await client.post(
        "/api/v1/jobs",
        json={
            "definition": {
                "passes": [{"id": "batch", "type": "generate_image", "input": {"prompt": "Chairs"}}]
            }
        },
    )
    assert draft.status_code == 201
    job = f"/api/v1/jobs/{draft.json()['id']}"
    assert (await client.post(job + "/start")).status_code == 200
    assert (await client.post(job + "/passes/batch/start")).status_code == 200
    result = await client.post(job + "/passes/batch/complete", json={"outputs": {"images": refs}})
    assert result.status_code == 200
    body = result.json()
    assert [
        item["asset_id"] for item in body["execution"]["asset_bindings"]["batch"]["images"]
    ] == [ref["asset_id"] for ref in refs]
    assert [item["id"] for item in body["assets"]] == [ref["asset_id"] for ref in refs]


@pytest.mark.parametrize(
    "data",
    [
        {},
        {"type": "generation", "input": {"prompt": "Chair"}, "start": True},
        {"type": "generation"},
        {"input": {"prompt": "Chair"}},
        {"type": "unknown", "input": {"prompt": "Chair"}},
        {"type": "generation", "input": None},
        {"type": "generation", "input": []},
        {"type": "generation", "input": {}},
        *(
            {"type": "generation", "input": {"prompt": v}}
            for v in ["", " \t\n", 123, True, None, []]
        ),
        {"type": "generation", "input": {"prompt": "Chair", "command": "anything"}},
        {"type": "generation", "input": {"prompt": "Chair"}, "status": "succeeded"},
        {"type": "generation", "input": {"prompt": "Chair"}, "id": str(uuid4())},
    ],
)
async def test_invalid_json_is_rejected_without_creating_a_job(jobs, data):
    _, client = jobs
    response = await client.post("/api/v1/jobs", json=data)
    assert response.status_code == 422
    assert response.json()["code"] == "validation_error"
    assert response.json()["field_errors"]
    assert (await client.get("/api/v1/jobs")).json() == []


async def test_job_reads_preserve_explicit_status_errors_unknown_types_and_order(jobs):
    app, client = jobs
    now = datetime.now(UTC)
    async with app.state.job_service.sessions.begin() as session:
        session.add_all(
            [
                JobRecord(id="legacy", status="draft"),
                JobRecord(
                    id="failure",
                    type="generation",
                    input={"prompt": "Chair"},
                    status="failed",
                    created_at=now,
                    completed_at=now,
                    error={"code": "generation_failed", "message": "Generation failed."},
                ),
                JobRecord(
                    id="future",
                    type="future_pipeline",
                    input={"other": True},
                    status="running",
                    created_at=now,
                    started_at=now,
                ),
            ]
        )
    rows = (await client.get("/api/v1/jobs")).json()
    assert [row["id"] for row in rows] == ["failure", "future", "legacy"]
    assert rows[0]["status"] == "failed" and rows[0]["error"]["code"] == "generation_failed"
    assert rows[1]["type"] == "future_pipeline" and rows[1]["prompt"] is None
    assert rows[2]["type"] is rows[2]["created_at"] is rows[2]["prompt"] is None


@pytest.mark.parametrize("name", [None, "  Hero shot  "])
async def test_job_name_is_saved_separately_from_the_definition(jobs, name):
    _, client = jobs
    response = await client.post(
        "/api/v1/jobs",
        json={"name": name, "definition": {"passes": []}},
    )
    assert response.status_code == 201
    job = response.json()
    assert job["name"] == (name.strip() if name else None)
    assert "name" not in job["definition"]
    assert (await client.get(f"/api/v1/jobs/{job['id']}")).json()["name"] == job["name"]


@pytest.mark.parametrize("name", ["x" * 201, "", " \t\n", 12, [], {}])
async def test_invalid_job_names_do_not_create_jobs(jobs, name):
    _, client = jobs
    response = await client.post(
        "/api/v1/jobs",
        json={"name": name, "definition": {"passes": []}},
    )
    assert response.status_code == 422
    assert (await client.get("/api/v1/jobs")).json() == []
