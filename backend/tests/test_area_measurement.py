from contextlib import asynccontextmanager

import pytest
from conftest import create_editor_app
from fastapi import Request
from httpx import ASGITransport, AsyncClient
from pydantic import ValidationError

from camera_path.config import Settings
from camera_path.persistence.records import AreaMeasurementRecord
from camera_path.repositories import ProjectRepository
from camera_path.routers.dependencies import ProjectServiceDep, guard_project_mutation
from camera_path.services import measurement_units
from camera_path.services.area_measurements import (
    AreaMeasurement,
    AreaMeasurementCreate,
    _measurement,
    _set_vertices,
)
from camera_path.trajectory import GeometryError

TILTED = [[1, 2, 3], [4, 2, 3], [4, 5, 7], [1, 5, 7]]


def test_derived_area_uses_squared_shared_scale_without_changing_raw_geometry(monkeypatch):
    raw = [[1, 2, 3], [4, 2, 3], [4, 5, 7], [1 + 1e-10, 5, 7]]
    record = AreaMeasurementRecord(id="m", project_id="p", tint=None)
    _set_vertices(record, [tuple(p) for p in raw])
    nominal = _measurement(record)
    monkeypatch.setattr(measurement_units, "METRES_PER_WORLD_UNIT", 2.0)
    scaled = _measurement(record)
    assert nominal.area_m2 == pytest.approx(15)
    assert scaled.area_m2 == pytest.approx(60)
    assert scaled.model_dump(mode="json") == {
        **nominal.model_dump(mode="json"),
        "area_m2": scaled.area_m2,
        "vertices": raw,
    }
    assert record.vertices == raw


def test_derived_area_rejects_nonfinite_metric_conversion(monkeypatch):
    record = AreaMeasurementRecord(id="m", project_id="p", tint=None)
    _set_vertices(record, [tuple(p) for p in TILTED])
    monkeypatch.setattr(measurement_units, "METRES_PER_WORLD_UNIT", 1e154)
    with pytest.raises(GeometryError, match="finite metric range"):
        _measurement(record)


@pytest.mark.parametrize("field", ["anchor", "area_m2", "triangles", "project_id", "label"])
def test_create_does_not_accept_derived_or_foreign_fields(field):
    with pytest.raises(ValidationError, match="Extra inputs are not permitted"):
        AreaMeasurementCreate.model_validate({"vertices": TILTED, field: None})


@pytest.mark.parametrize("value", [2**53 + 1, -(2**53 + 1), 2**1023 + 1, 2**1024, -(2**1024)])
def test_area_input_rejects_inexact_integer_coordinates(value):
    with pytest.raises(ValidationError, match="exactly representable in binary64") as raised:
        AreaMeasurementCreate.model_validate({"vertices": [TILTED[0], [4, 2, value], *TILTED[2:]]})
    assert raised.value.errors()[0]["loc"] == ("vertices", 1, 2)


@pytest.mark.parametrize("value", [2**53 - 1, 2**53, 2**53 + 2, -(2**53 + 2), 2**1023, 0.1])
def test_area_input_preserves_exact_integers_and_ordinary_floats(value):
    admitted = AreaMeasurementCreate.model_validate({"vertices": [[value, 2, 3], *TILTED[1:]]})
    assert isinstance(admitted.vertices[0][0], float)
    assert admitted.vertices[0][0] == value


@pytest.mark.parametrize("value", [True, "1", float("inf"), -float("inf"), float("nan")])
def test_area_input_still_rejects_non_numeric_and_nonfinite_coordinates(value):
    with pytest.raises(ValidationError) as raised:
        AreaMeasurementCreate.model_validate({"vertices": [[value, 2, 3], *TILTED[1:]]})
    assert raised.value.errors()[0]["loc"] == ("vertices", 0, 0)
    assert raised.value.errors()[0]["type"] == (
        "float_type" if isinstance(value, (bool, str)) else "finite_number"
    )


def test_area_schema_describes_bounds_tolerance_and_read_only_fields():
    vertices = AreaMeasurementCreate.model_json_schema()["properties"]["vertices"]
    assert (vertices["minItems"], vertices["maxItems"]) == (3, 128)
    assert "1e-08" in vertices["description"]
    for field in ("area_m2", "triangles", "anchor"):
        assert AreaMeasurement.model_json_schema()["properties"][field]["readOnly"] is True


@pytest.mark.parametrize("method", ["POST", "PATCH", "DELETE", "RESET", "DELETE_PROJECT"])
async def test_area_mutation_rechecks_revision_after_http_guard(tmp_path, method):
    url = f"sqlite+aiosqlite:///{tmp_path / 'race.sqlite3'}"
    first_repo, second_repo = ProjectRepository(url), ProjectRepository(url)
    settings = Settings(_env_file=None, database_url=url)
    first_app = create_editor_app(settings, first_repo)
    second_app = create_editor_app(settings, second_repo)
    try:
        async with (
            AsyncClient(transport=ASGITransport(app=first_app), base_url="http://one") as first,
            AsyncClient(transport=ASGITransport(app=second_app), base_url="http://two") as second,
        ):
            project = await first.post("/api/v1/projects", json={"name": "Area race"})
            assert project.status_code == 201
            root = f"/api/v1/projects/{project.json()['id']}"
            path = root + "/area-measurements"
            saved = await first.post(
                path, headers={"If-Match": project.headers["etag"]}, json={"vertices": TILTED}
            )
            assert saved.status_code == 201
            item = f"{path}/{saved.json()['id']}"
            match = {"If-Match": saved.headers["etag"]}
            other_write = None

            async def write_between_guard_and_service(
                request: Request, project_id: str, service: ProjectServiceDep
            ):
                nonlocal other_write
                async with asynccontextmanager(guard_project_mutation)(
                    request, project_id, service, request.headers.get("If-Match")
                ):
                    other_write = await second.patch(item, headers=match, json={"tint": "#008899"})
                    assert other_write.status_code == 200 and other_write.headers["etag"] == '"2"'
                    yield

            first_app.dependency_overrides[guard_project_mutation] = write_between_guard_and_service
            if method == "POST":
                stale = await first.post(path, headers=match, json={"vertices": TILTED})
            elif method == "PATCH":
                stale = await first.patch(item, headers=match, json={"tint": "#998800"})
            elif method == "RESET":
                stale = await first.post(root + "/reset", headers=match)
            else:
                stale = await first.delete(
                    root if method == "DELETE_PROJECT" else item, headers=match
                )
            assert stale.status_code == 409 and stale.json()["code"] == "revision_conflict"
            assert other_write is not None
            for url_path, expected in ((item, other_write.json()), (path, [other_write.json()])):
                read = await second.get(url_path, headers={"If-None-Match": saved.headers["etag"]})
                assert read.status_code == 200 and read.headers["etag"] == '"2"'
                assert read.json() == expected
    finally:
        await first_repo.close()
        await second_repo.close()
