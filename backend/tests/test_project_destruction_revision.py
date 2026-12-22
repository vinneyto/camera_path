from contextlib import asynccontextmanager

import pytest
from conftest import create_editor_app
from fastapi import Request
from httpx import ASGITransport, AsyncClient

from camera_path.config import Settings
from camera_path.repositories import ProjectRepository
from camera_path.routers.dependencies import ProjectServiceDep, guard_project_mutation


@pytest.mark.parametrize(("method", "suffix"), [("POST", "/reset"), ("DELETE", "")])
async def test_project_destruction_rejects_measurement_committed_after_guard(
    tmp_path, method, suffix
):
    url = f"sqlite+aiosqlite:///{tmp_path / 'shared.sqlite3'}"
    first_repo, second_repo = ProjectRepository(url), ProjectRepository(url)
    settings = Settings(_env_file=None, database_url=url)
    first_app = create_editor_app(settings, first_repo)
    second_app = create_editor_app(settings, second_repo)
    try:
        async with (
            AsyncClient(transport=ASGITransport(app=first_app), base_url="http://first") as first,
            AsyncClient(
                transport=ASGITransport(app=second_app), base_url="http://second"
            ) as second,
        ):
            created = await first.post("/api/v1/projects", json={"name": "Measured"})
            assert created.status_code == 201
            etag = created.headers["etag"]
            assert etag == '"0"'
            project_path = f"/api/v1/projects/{created.json()['id']}"
            measurement_path = project_path + "/distance-measurements"
            saved = None

            async def commit_between_guard_and_write(
                request: Request, project_id: str, service: ProjectServiceDep
            ):
                nonlocal saved
                async with asynccontextmanager(guard_project_mutation)(
                    request, project_id, service, request.headers.get("If-Match")
                ):
                    assert request.state.project_write_revision == 0
                    # Use another real app/connection while the first app's guard is held.
                    saved = await second.post(
                        measurement_path,
                        headers={"If-Match": etag},
                        json={"start": [1, 2, 3], "end": [1, 5, 7]},
                    )
                    assert saved.status_code == 201
                    assert saved.headers["etag"] == '"1"'
                    yield

            first_app.dependency_overrides[guard_project_mutation] = commit_between_guard_and_write
            stale = await first.request(method, project_path + suffix, headers={"If-Match": etag})
            assert stale.status_code == 409, stale.text
            assert stale.json()["code"] == "revision_conflict"
            assert saved is not None
            current = await second.get(project_path)
            assert current.status_code == 200 and current.headers["etag"] == '"1"'
            assert current.json() == {**created.json(), "revision": 1}
            exact_path = f"{measurement_path}/{saved.json()['id']}"
            measurement = await second.get(exact_path)
            assert measurement.status_code == 200 and measurement.headers["etag"] == '"1"'
            assert measurement.json() == saved.json()

            del first_app.dependency_overrides[guard_project_mutation]
            current_match = {"If-Match": '"1"'}
            valid = await first.request(method, project_path + suffix, headers=current_match)
            if method == "POST":
                assert valid.status_code == 200 and valid.headers["etag"] == '"2"'
                assert valid.json() == {**created.json(), "revision": 2}
                remaining = await second.get(measurement_path)
                assert remaining.status_code == 200 and remaining.headers["etag"] == '"2"'
                assert remaining.json() == []
            else:
                assert valid.status_code == 204 and valid.headers["etag"] == '"1"'
                assert (await second.get(project_path)).status_code == 404
                for missing_method, missing_suffix in [("POST", "/reset"), ("DELETE", "")]:
                    missing = await first.request(
                        missing_method, project_path + missing_suffix, headers=current_match
                    )
                    assert missing.status_code == 404
                    assert missing.json()["code"] == "project_not_found"
            assert (await second.get(exact_path)).status_code == 404
    finally:
        await first_repo.close()
        await second_repo.close()
