from fastapi import Request

from camera_path.api import create_app
from camera_path.routers.auth import require_client, require_editor, require_project_data_actor
from camera_path.services.jobs import JobCreate


def create_editor_app(*args, legacy_jobs=False, **kwargs):
    """Existing business-operation tests run as an editor, with auth tested separately."""
    app = create_app(*args, **kwargs)
    app.dependency_overrides[require_editor] = lambda: "test-editor"
    app.dependency_overrides[require_client] = lambda: True
    app.dependency_overrides[require_project_data_actor] = lambda: "test-editor"
    if legacy_jobs:
        # Populate old rows to exercise the completion and read paths on upgraded databases.
        @app.post("/test/legacy-jobs", status_code=201, include_in_schema=False)
        async def fixture_legacy_job(data: JobCreate, request: Request):
            return await app.state.job_service.create(data, request)

    return app
