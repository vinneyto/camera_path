import ast
import asyncio
import os
import subprocess
import sys
from pathlib import Path
from unittest.mock import AsyncMock, Mock

import pytest
from starlette.routing import NoMatchFound

from camera_path.api import create_app
from camera_path.composition import with_infrastructure
from camera_path.config import Settings
from camera_path.dev.auth_email import SmtpAuthEmailSender
from camera_path.dev.library_storage import LocalLibraryStorage
from camera_path.repositories import ProjectRepository
from camera_path.services.app_dependencies import AppDependencies


def configuration(tmp_path, **values):
    return Settings(
        _env_file=None,
        database_url=f"sqlite+aiosqlite:///{tmp_path / 'db.sqlite3'}",
        library_directory=tmp_path / "library",
        **values,
    )


def has_route(application, name, **parameters):
    try:
        application.url_path_for(name, **parameters)
    except NoMatchFound:
        return False
    return True


def test_default_composition_has_only_filesystem_routes_and_smtp(tmp_path):
    app = create_app(configuration(tmp_path))
    assert isinstance(app.state.library_service.storage, LocalLibraryStorage)
    assert isinstance(app.state.auth_service.factor.sender, SmtpAuthEmailSender)
    assert has_route(app, "download_local_library_content", asset_id="asset")
    assert "/api/v1/dev/job-completions" not in app.openapi()["paths"]
    assert not (tmp_path / "db.sqlite3").exists()


def test_storage_override_controls_local_routes(tmp_path):
    pytest.importorskip("boto3")
    from camera_path.aws.library_storage import S3LibraryStorage

    store = S3LibraryStorage(Mock(), "test-library")
    app = create_app(configuration(tmp_path), library_storage=store)
    assert app.state.library_service.storage is store
    assert "/api/v1/dev/job-completions" not in app.openapi()["paths"]
    assert not has_route(app, "download_local_library_content", asset_id="asset")
    assert not has_route(app, "download_local_library_thumbnail", asset_id="asset")


def test_local_override_bypasses_configured_s3_construction(tmp_path, monkeypatch):
    pytest.importorskip("boto3")
    from camera_path.aws.library_storage import S3LibraryStorage

    def unexpected(*args):
        raise AssertionError("An explicit storage override must bypass the configured provider")

    monkeypatch.setattr(S3LibraryStorage, "from_settings", unexpected)
    store = LocalLibraryStorage(tmp_path / "override")
    app = create_app(
        configuration(
            tmp_path, CAMERA_PATH_AWS_LIBRARY_STORAGE="s3", CAMERA_PATH_AWS_S3_BUCKET="unused"
        ),
        library_storage=store,
    )
    assert app.state.library_service.storage is store
    assert has_route(app, "download_local_library_content", asset_id="asset")


def test_s3_and_ses_composition(tmp_path, monkeypatch):
    boto3 = pytest.importorskip("boto3")
    from camera_path.aws.auth_email import SesAuthEmailSender
    from camera_path.aws.library_storage import S3LibraryStorage

    session = Mock()
    monkeypatch.setattr(boto3, "Session", Mock(return_value=session))
    app = create_app(
        configuration(
            tmp_path,
            environment="production",
            auth_email_delivery="ses",
            CAMERA_PATH_AWS_LIBRARY_STORAGE="s3",
            CAMERA_PATH_AWS_S3_BUCKET="test-library",
        )
    )
    assert isinstance(app.state.auth_service.factor.sender, SesAuthEmailSender)
    assert isinstance(app.state.library_service.storage, S3LibraryStorage)
    assert not has_route(app, "download_local_library_content", asset_id="asset")
    assert [call.args[0] for call in session.client.call_args_list] == ["s3"]


def test_local_startup_needs_no_aws_packages(tmp_path):
    environment = {
        name: value
        for name, value in os.environ.items()
        if not name.startswith(("CAMERA_PATH_", "AWS_", "OPENAI_"))
    }
    environment["CAMERA_PATH_DATABASE_URL"] = f"sqlite+aiosqlite:///{tmp_path / 'db.sqlite3'}"
    environment["CAMERA_PATH_LIBRARY_DIRECTORY"] = str(tmp_path / "library")
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            "import sys; sys.modules['boto3'] = None; sys.modules['botocore'] = None; "
            "from camera_path.api import create_app; from camera_path.config import Settings; "
            "app = create_app(Settings(_env_file=None, auth_second_factor='off')); "
            "assert app.state.auth_service.factor is None; "
            "app.openapi()",
        ],
        env=environment,
        cwd=tmp_path,
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert result.returncode == 0, result.stderr
    assert not (tmp_path / "db.sqlite3").exists()


def test_raw_factory_uses_only_injected_contracts_and_core_routes(tmp_path):
    configured = configuration(tmp_path)
    repository = ProjectRepository(configured.database_url)
    store = LocalLibraryStorage(tmp_path / "injected")
    sender = Mock()
    dependencies = AppDependencies(repository, False, store, sender)
    app = create_app.__wrapped__(configured, dependencies)
    assert app.state.project_repository is repository
    assert app.state.library_service.storage is store
    assert app.state.auth_service.factor is sender
    assert "/api/v1/jobs" in app.openapi()["paths"]
    assert "/api/v1/dev/job-completions" not in app.openapi()["paths"]
    assert not has_route(app, "download_local_library_content", asset_id="asset")


def test_adapter_routes_refresh_precomputed_openapi(tmp_path):
    @with_infrastructure
    def precomputed(configured, dependencies):
        app = create_app.__wrapped__(configured, dependencies)
        app.openapi()
        return app

    app = precomputed(configuration(tmp_path))
    assert app.openapi_schema is None
    assert has_route(app, "download_local_library_content", asset_id="asset")


@pytest.mark.parametrize("owns_repository", [True, False])
async def test_lifespan_cancels_runner_and_closes_only_owned_repository(
    tmp_path, monkeypatch, owns_repository
):
    configured = configuration(tmp_path)
    injected = None if owns_repository else ProjectRepository(configured.database_url)
    app = create_app(configured, repository=injected)
    repository = app.state.project_repository
    close = AsyncMock(wraps=repository.close)
    monkeypatch.setattr(repository, "close", close)
    started, stopped = asyncio.Event(), asyncio.Event()

    async def run():
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            stopped.set()

    runner = AsyncMock(side_effect=run)
    monkeypatch.setattr(app.state.image_jobs, "run", runner)
    try:
        with pytest.raises(RuntimeError, match="Serving failed"):
            async with app.router.lifespan_context(app):
                await asyncio.wait_for(started.wait(), timeout=2)
                assert repository._initialized
                raise RuntimeError("Serving failed")
        assert stopped.is_set()
        runner.assert_awaited_once()
        assert close.await_count == int(owns_repository)
    finally:
        if not owns_repository:
            await repository.close()


def test_core_application_and_auth_do_not_import_providers():
    root = Path(__file__).parents[1] / "src/camera_path"
    for name in (
        "api.py",
        "services/auth.py",
        "services/app_dependencies.py",
        "services/job_completion.py",
        "services/job_completion_models.py",
    ):
        tree = ast.parse((root / name).read_text())
        for node in ast.walk(tree):
            modules = []
            if isinstance(node, ast.ImportFrom):
                modules = [node.module or ""]
            elif isinstance(node, ast.Import):
                modules = [alias.name for alias in node.names]
            assert not any(
                module.startswith(
                    (
                        "camera_path.aws",
                        "camera_path.dev",
                        "boto3",
                        "botocore",
                    )
                )
                for module in modules
            ), name


@pytest.mark.parametrize("failure", ["initialize", "runner"])
async def test_owned_repository_closes_when_startup_or_runner_fails(tmp_path, monkeypatch, failure):
    app = create_app(configuration(tmp_path))
    repository = app.state.project_repository
    close = AsyncMock(wraps=repository.close)
    monkeypatch.setattr(repository, "close", close)
    started = asyncio.Event()

    async def fail():
        started.set()
        raise RuntimeError("Infrastructure failed")

    if failure == "initialize":
        monkeypatch.setattr(repository, "initialize", fail)
    else:
        monkeypatch.setattr(app.state.image_jobs, "run", fail)
    with pytest.raises(RuntimeError, match="Infrastructure failed"):
        async with app.router.lifespan_context(app):
            await asyncio.wait_for(started.wait(), timeout=2)
    close.assert_awaited_once()


async def test_production_has_no_dev_routes_or_openapi_entries(tmp_path, monkeypatch):
    from uuid import uuid4

    from httpx import ASGITransport, AsyncClient

    import camera_path.composition as composition

    # HTTP routing needs no actual SES delivery or optional AWS SDK installation.
    monkeypatch.setattr(composition, "_email_sender", lambda settings: Mock())
    app = create_app(configuration(tmp_path, environment="production", auth_email_delivery="ses"))
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        for path in (
            "/api/v1/dev",
            "/api/v1/dev/",
            "/api/v1/dev/job-completions",
            f"/api/v1/dev/job-completions/{uuid4()}",
            "/api/v1/dev/unknown",
        ):
            assert (await client.get(path)).status_code == 404
            assert (await client.post(path, json={})).status_code == 404
        assert (await client.post("/api/v1/jobs")).status_code == 401
        schema = (await client.get("/api/v1/openapi.json")).json()
        assert not any(
            path == "/api/v1/dev" or path.startswith("/api/v1/dev/") for path in schema["paths"]
        )
