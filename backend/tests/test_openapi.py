import json
from pathlib import Path

import pytest
from conftest import create_editor_app as create_app
from httpx import ASGITransport, AsyncClient
from sqlalchemy import event

from camera_path.config import Settings
from camera_path.export_openapi import export_schema
from camera_path.repositories import ProjectRepository


async def test_project_metadata_counts_use_one_query_for_any_list_size(app) -> None:
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        first = (await client.post("/api/v1/projects", json={"name": "First"})).json()
        second = (await client.post("/api/v1/projects", json={"name": "Second"})).json()
        assert (first["anchor_count"], first["segment_count"]) == (0, 0)

        project_id = first["id"]
        for label, position in (("A", [0, 0, 0]), ("B", [1, 0, 0])):
            await client.post(
                f"/projects/{project_id}/anchors",
                json={"label": label, "surface_position": position},
            )
        project = (await client.get(f"/projects/{project_id}")).json()
        anchor_ids = list(project["anchors"])
        await client.post(
            f"/projects/{project_id}/segments/spline", json={"anchor_ids": anchor_ids}
        )

        statements = []

        def record_query(_conn, _cursor, statement, _parameters, _context, _executemany):
            if statement.lstrip().upper().startswith("SELECT"):
                statements.append(statement)

        engine = app.state.project_repository.engine
        event.listen(engine.sync_engine, "before_cursor_execute", record_query)
        try:
            response = await client.get("/api/v1/projects")
            assert len(statements) == 1
        finally:
            event.remove(engine.sync_engine, "before_cursor_execute", record_query)

        projects = {item["id"]: item for item in response.json()}
        assert (projects[project_id]["anchor_count"], projects[project_id]["segment_count"]) == (
            2,
            1,
        )
        assert (
            projects[second["id"]]["anchor_count"],
            projects[second["id"]]["segment_count"],
        ) == (
            0,
            0,
        )
        assert (await client.get(f"/api/v1/projects/{project_id}")).json() == projects[project_id]

        await client.delete(f"/projects/{project_id}/trajectory")
        after_clear = (await client.get("/api/v1/projects")).json()
        assert next(item for item in after_clear if item["id"] == project_id)["segment_count"] == 0


@pytest.fixture
def app(tmp_path):
    database_url = f"sqlite+aiosqlite:///{tmp_path / 'openapi.sqlite3'}"
    settings = Settings(_env_file=None, database_url=database_url)
    return create_app(settings, ProjectRepository(database_url))


async def test_scalar_replaces_builtin_documentation(app) -> None:
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.get("/docs")
        schema_response = await client.get("/api/v1/openapi.json")
        redoc_response = await client.get("/redoc")

    assert response.status_code == 200
    assert "scalar" in response.text.lower()
    assert schema_response.status_code == 200
    assert redoc_response.status_code == 404


async def test_pass_definitions_and_execution_skill_are_discoverable(app) -> None:
    schema = app.openapi()
    jobs = next(tag for tag in schema["tags"] if tag["name"] == "Jobs")
    assert jobs["externalDocs"]["url"] == (
        "https://api.camerapath.dev/skills/camera-path-job-execution/v1/SKILL.md"
    )
    models = schema["components"]["schemas"]
    assert models["Generate3dgsPass"]["x-pass-outputs"]["model"] == {
        "$ref": "#/components/schemas/GaussianSplatAssetRef"
    }
    assert "GaussianSplatAssetRef" in models
    assert "PublishImagePass" not in models
    assert models["ReplaceAnchorPass"]["x-pass-outputs"]["scene_object"] == {
        "$ref": "#/components/schemas/SceneObjectRef"
    }
    worker_replace = schema["paths"][
        "/api/v1/inference/jobs/{job_id}/passes/{pass_id}/replace-anchor"
    ]["post"]
    assert worker_replace["operationId"] == "replaceInferencePassAnchor"
    assert worker_replace["parameters"][-1]["name"] == "If-Match"
    assert worker_replace["parameters"][-1]["required"]
    replace = schema["paths"][
        "/api/v1/projects/{project_id}/anchors/{anchor_id}/replace-with-asset"
    ]["post"]
    assert replace["operationId"] == "replaceAnchorWithAsset"
    assert replace["parameters"][-1]["name"] == "If-Match"
    assert replace["parameters"][-1]["required"]
    assert "ETag" in replace["responses"]["201"]["headers"]
    create = schema["paths"]["/api/v1/jobs"]["post"]
    example = create["description"].split("```json\n")[1].split("\n```")[0]
    assert json.loads(example)["definition"]["passes"][1]["input"]["image"] == {
        "$ref": "chair_image.image"
    }
    assert json.loads(example)["definition"]["passes"][2]["input"]["asset"] == {
        "$ref": "chair_model.model"
    }
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.get("/skills/camera-path-job-execution/v1/SKILL.md")
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/markdown")
    assert "name: camera-path-job-execution" in response.text


async def test_openapi_contains_only_canonical_business_routes(app) -> None:
    schema = app.openapi()
    assert schema["paths"]
    assert all(path.startswith("/api/v1/") for path in schema["paths"])
    assert "/api/v1/projects/{project_id}/camera/depth-of-field/keyframes" in schema["paths"]
    assert "/projects" not in schema["paths"]
    assert "/health" not in schema["paths"]

    operations = [
        operation
        for path_item in schema["paths"].values()
        for method, operation in path_item.items()
        if method in {"get", "post", "patch", "delete"}
    ]
    operation_ids = [operation["operationId"] for operation in operations]
    assert len(operation_ids) == len(set(operation_ids))
    assert all(operation.get("tags") for operation in operations)
    assert all(operation.get("summary") for operation in operations)
    assert all(operation.get("description") for operation in operations)


async def test_openapi_describes_concurrency_errors_unions_and_sse(app) -> None:
    schema = app.openapi()
    mutation = schema["paths"]["/api/v1/projects/{project_id}/anchors"]["post"]
    if_match = next(item for item in mutation["parameters"] if item["name"] == "If-Match")
    assert if_match["required"] is True
    assert mutation["responses"]["201"]["headers"]["ETag"]
    assert mutation["responses"]["409"]["content"]["application/json"]["schema"] == {
        "$ref": "#/components/schemas/ErrorResponse"
    }

    aim = schema["components"]["schemas"]["CameraKeyframeCreate"]["properties"]["aim"]
    assert aim["discriminator"]["propertyName"] == "kind"
    focus = schema["components"]["schemas"]["DepthOfFieldKeyframeCreate"]["properties"]["focus"]
    assert focus["discriminator"]["propertyName"] == "kind"

    stream = schema["paths"]["/api/v1/projects/{project_id}/chat/messages/stream"]["post"]
    assert "text/event-stream" in stream["responses"]["200"]["content"]
    assert all(event in stream["description"] for event in ("delta", "result", "error"))


async def test_versioned_routes_use_etag_and_if_match_while_legacy_routes_do_not(app) -> None:
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        created = await client.post("/api/v1/projects", json={"name": "Versioned"})
        project_id = created.json()["id"]
        assert created.headers["etag"] == '"0"'

        missing = await client.post(
            f"/api/v1/projects/{project_id}/anchors",
            json={"label": "A", "surface_position": [0, 0, 0]},
        )
        assert missing.status_code == 428
        assert missing.json()["code"] == "if_match_required"

        updated = await client.post(
            f"/api/v1/projects/{project_id}/anchors",
            headers={"If-Match": created.headers["etag"]},
            json={"label": "A", "surface_position": [0, 0, 0]},
        )
        assert updated.status_code == 201
        assert updated.headers["etag"] == '"1"'
        assert updated.json()["label"] == "A"
        assert "anchors" not in updated.json()

        anchors = await client.get(f"/api/v1/projects/{project_id}/anchors")
        assert anchors.json() == [updated.json()]
        assert anchors.headers["etag"] == '"1"'

        stale = await client.patch(
            f"/api/v1/projects/{project_id}",
            headers={"If-Match": '"0"'},
            json={"name": "Stale"},
        )
        assert stale.status_code == 409
        assert stale.json()["code"] == "revision_conflict"

        legacy = await client.patch(
            f"/projects/{project_id}",
            json={"name": "Legacy"},
        )
        assert legacy.status_code == 200
        assert legacy.json()["name"] == "Legacy"

        current = await client.get(f"/api/v1/projects/{project_id}")
        assert current.headers["etag"] == f'"{current.json()["revision"]}"'


async def test_versioned_errors_follow_error_response_schema(app) -> None:
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.post("/api/v1/projects", json={"name": ""})

    assert response.status_code == 422
    body = response.json()
    assert body["code"] == "validation_error"
    assert body["detail"] == "Request validation failed"
    assert body["field_errors"][0]["location"] == ["body", "name"]


def test_comment_client_auth_and_revision_contract_is_scoped(app) -> None:
    operations = {
        op["operationId"]: op
        for routes in app.openapi()["paths"].values()
        for op in routes.values()
    }
    approved = {
        name
        for name, op in operations.items()
        if op.get("x-camera-path-auth") == "approved-local-agent"
    }
    assert approved == {"convertSceneMarker"}
    comment_clients = {
        name
        for name, op in operations.items()
        if op.get("x-camera-path-auth") == "self-issued-local-client"
    }
    assert comment_clients == {
        "getCommentThread",
        "getCommentAnnotationImage",
        "createCommentThread",
        "appendCommentThreadMessage",
        "setCommentThreadWorkflow",
        "updateCommentThreadMessage",
        "deleteCommentThreadMessage",
        "attachCommentAnnotation",
        "removeCommentAnnotation",
        "getCommentSceneDiff",
        "replaceCommentSceneDiff",
        "createCommentSceneProposal",
        "getCommentFileOriginal",
    }
    assert {name for name in comment_clients if "403" in operations[name]["responses"]} == {
        "deleteCommentThreadMessage",
        "removeCommentAnnotation",
    }
    for name in comment_clients:
        op = operations[name]
        assert op["security"] == [{"HTTPBearer": []}]
        assert op["description"]
        assert op["responses"]["401"]["description"] == (
            "Valid editor session or self-issued local client API key required."
        )
        if name in {"getCommentSceneDiff", "replaceCommentSceneDiff", "createCommentSceneProposal"}:
            assert all(p["name"] != "If-Match" for p in op["parameters"])
            success = next(value for code, value in op["responses"].items() if code.startswith("2"))
            assert "ETag" not in success.get("headers", {})
        elif name not in {
            "getCommentThread",
            "getCommentAnnotationImage",
            "getCommentFileOriginal",
        }:
            assert next(p for p in op["parameters"] if p["name"] == "If-Match")["required"]
            assert "428" in op["responses"]
            success = next(value for code, value in op["responses"].items() if code.startswith("2"))
            assert "ETag" in success["headers"]
    original_response = operations["getCommentFileOriginal"]["responses"]["200"]["content"]
    assert set(original_response) == {"application/octet-stream", "image/png"}
    for name in approved:
        assert operations[name]["security"] == [{"HTTPBearer": []}]
        assert operations[name]["responses"]["401"]["description"] == (
            "Valid editor session or operator-approved local agent API key required."
        )
    for name in ("createProject", "resetProject", "createLibraryUpload", "deleteLibraryAssets"):
        assert operations[name]["responses"]["401"]["description"] == (
            "Valid editor session or agent API key required."
        )
    for name in ("changeEditorPassword", "createApiKey"):
        assert operations[name]["responses"]["401"]["description"] == "Valid editor JWT required."
    apply = operations["applyCommentSceneDiff"]
    assert apply["security"] == [{"HTTPBearer": []}]
    assert "x-camera-path-auth" not in apply
    assert apply["responses"]["401"]["description"] == "Valid editor JWT required."
    assert next(p for p in apply["parameters"] if p["name"] == "If-Match")["required"]
    assert "ETag" in apply["responses"]["200"]["headers"]


def test_public_comment_operations_are_strictly_reads(app) -> None:
    schema = app.openapi()
    exposed = [
        (method, op)
        for path, methods in schema["paths"].items()
        if "/public-thread" in path or "/public-comment-scene-diffs" in path
        for method, op in methods.items()
    ]
    assert {op["operationId"] for _, op in exposed} == {
        "getPublicCommentThread",
        "getPublicCommentScreenshot",
        "getPublicCommentAttachment",
        "listPublicPendingScenePreviews",
        "getPublicScenePreviewFile",
    }
    assert len(exposed) == 5
    assert all(
        method == "get" and "security" not in op and "requestBody" not in op
        for method, op in exposed
    )
    messages = schema["components"]["schemas"]["PublicCommentMessage"]["properties"]
    assert set(messages).isdisjoint({"author_id", "scene_view", "annotation"})


def test_scene_matrix_patch_is_optional_but_not_nullable(app) -> None:
    models = app.openapi()["components"]["schemas"]
    patch = models["SceneObjectUpdate"]
    assert "local_matrix" not in patch.get("required", ())
    matrix = patch["properties"]["local_matrix"]
    assert matrix["type"] == "array"
    assert matrix["items"]["type"] == "number"
    assert matrix["minItems"] == matrix["maxItems"] == 16
    assert "default" not in matrix
    for name in ("SceneObject", "SceneObjectCreate"):
        assert {
            option["type"] for option in models[name]["properties"]["local_matrix"]["anyOf"]
        } == {
            "array",
            "null",
        }


@pytest.mark.parametrize(
    ("suffix", "operation_id", "success"),
    [
        ("/group", "groupSceneObjects", "201"),
        ("/{object_id}/ungroup", "ungroupSceneObjects", "204"),
    ],
)
def test_scene_group_mutations_document_success_etag(app, suffix, operation_id, success) -> None:
    path = "/api/v1/projects/{project_id}/scene-objects" + suffix
    operation = app.openapi()["paths"][path]["post"]
    assert operation["operationId"] == operation_id
    assert next(item for item in operation["parameters"] if item["name"] == "If-Match")["required"]
    response = operation["responses"][success]
    assert response["headers"]["ETag"]["schema"]["type"] == "string"
    if success == "201":
        assert response["content"]["application/json"]["schema"] == {
            "$ref": "#/components/schemas/SceneObject"
        }
    else:
        assert "content" not in response and "requestBody" not in operation


def test_exported_schema_is_generated_from_the_application(app, tmp_path) -> None:
    destination = tmp_path / "openapi.json"
    export_schema(destination)
    assert json.loads(destination.read_text()) == app.openapi()


def test_checked_in_schema_is_current(app) -> None:
    assert json.loads(Path("openapi.json").read_text(encoding="utf-8")) == app.openapi()
