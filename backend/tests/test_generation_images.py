"""Image lifecycle through the real API and the generation/import contracts."""

import io
from uuid import uuid4

import pytest
from conftest import create_editor_app
from httpx import ASGITransport, AsyncClient
from PIL import Image

from camera_path.config import Settings
from camera_path.persistence.records import JobRecord


@pytest.fixture
async def images(tmp_path):
    app = create_editor_app(
        Settings(
            _env_file=None,
            database_url=f"sqlite+aiosqlite:///{tmp_path / 'db.sqlite3'}",
            library_directory=tmp_path / "library",
        ),
        legacy_jobs=True,
    )
    await app.state.project_repository.initialize()
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        yield app, client
    await app.state.project_repository.close()


async def fail_job(app, job_id):
    async with app.state.project_repository.session_factory.begin() as session:
        job = await session.get(JobRecord, job_id)
        app.state.inference.mark_failed(job, "generation_failed", "Trellis generation failed.")


async def upload(client, data, fmt="png"):
    response = await client.post(
        "/api/v1/library/uploads",
        json={
            "name": f"Original.{fmt}",
            "format": fmt,
            "size_bytes": len(data),
        },
    )
    assert response.status_code == 201
    pending = response.json()
    assert (await client.put(pending["upload_url"], content=data)).status_code == 204
    return await client.post(f"/api/v1/library/{pending['id']}/complete")


def picture(fmt="PNG"):
    stream = io.BytesIO()
    Image.new("RGB", (12, 15), "red").save(stream, format=fmt)
    return stream.getvalue()


@pytest.mark.parametrize(
    "fmt,pil_fmt,mime",
    [
        ("png", "PNG", "image/png"),
        ("jpg", "JPEG", "image/jpeg"),
        ("jpeg", "JPEG", "image/jpeg"),
        ("webp", "WEBP", "image/webp"),
    ],
)
async def test_original_images_are_validated_and_served_without_rewriting(
    images, fmt, pil_fmt, mime
):
    _, client = images
    data = picture(pil_fmt)
    response = await upload(client, data, fmt)
    assert response.status_code == 200
    asset = response.json()
    content = await client.get(asset["thumbnail_url"])
    assert content.content == data and content.headers["content-type"] == mime
    assert (await client.get(asset["download_url"])).content == data
    assert (await upload(client, data[:16], fmt)).status_code == 422
    assert (await upload(client, b"RIFFthis is not a WebP", "webp")).status_code == 422


async def test_failed_job_releases_image_and_invalid_image_references_are_rejected(images):
    app, client = images
    image = (await upload(client, picture())).json()
    for parameters in (
        {"image_asset_id": str(uuid4())},
        {"image_asset_id": "invalid"},
        {"image_asset_id": image["id"], "prompt": "Both"},
        {"image_path": "/etc/passwd"},
    ):
        assert (
            await client.post(
                "/test/legacy-jobs",
                json={
                    "type": "generation",
                    "input": parameters,
                    "start": True,
                },
            )
        ).status_code == 422
    job = (
        await client.post(
            "/test/legacy-jobs",
            json={
                "type": "generation",
                "input": {"image_asset_id": image["id"]},
                "start": True,
            },
        )
    ).json()
    await fail_job(app, job["id"])
    assert (await client.delete(f"/api/v1/library/{image['id']}")).status_code == 204


async def test_image_is_locked_until_all_consumers_finish_and_cannot_be_placed_in_scene(images):
    app, client = images
    image = (await upload(client, picture())).json()
    jobs = [
        (
            await client.post(
                "/test/legacy-jobs",
                json={
                    "type": "generation",
                    "input": {"image_asset_id": image["id"]},
                    "start": True,
                },
            )
        ).json()
        for _ in range(2)
    ]
    for index, job in enumerate(jobs):
        await fail_job(app, job["id"])
        if index == 0:
            assert (await client.delete(f"/api/v1/library/{image['id']}")).status_code == 409
    project = (await client.post("/api/v1/projects", json={"name": "Image guard"})).json()["id"]
    project_url = f"/api/v1/projects/{project}"
    etag = (await client.get(project_url)).headers["etag"]
    rejected = await client.post(
        project_url + "/scene-objects",
        json={
            "library_asset_id": image["id"],
        },
        headers={"If-Match": etag},
    )
    assert rejected.status_code == 422
    assert (await client.get(project_url)).headers["etag"] == etag
    assert (await client.get(project_url + "/scene-objects")).json() == []
    assert (await client.delete(f"/api/v1/library/{image['id']}")).status_code == 204


@pytest.mark.parametrize(
    "name,expected",
    [
        (None, "Original.png"),
        ("", "Original.png"),
        (" \t", "Original.png"),
        ("Original", "Original"),
        ("My image study", "My image study"),
    ],
)
async def test_image_job_default_keeps_extension_and_explicit_names_are_preserved(
    images, name, expected
):
    _, client = images
    image = (await upload(client, picture())).json()
    response = await client.post(
        "/test/legacy-jobs",
        json={
            "type": "generation",
            "input": {"image_asset_id": image["id"]},
            "start": True,
            "name": name,
        },
    )
    assert response.status_code == 201
    job = response.json()
    assert job["name"] == expected
    assert job["input_asset"]["name"] == "Original.png"
    assert (await client.get("/api/v1/jobs")).json()[0]["name"] == expected
