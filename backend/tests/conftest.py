from fastapi import Request

from camera_path.api import create_app
from camera_path.routers.auth import require_editor
from camera_path.routers.jobs import require_job_author
from camera_path.services.jobs import JobCreate


def create_editor_app(*args, legacy_jobs=False, **kwargs):
    """Existing business-operation tests run as an editor, with auth tested separately."""
    app = create_app(*args, **kwargs)
    app.dependency_overrides[require_editor] = lambda: "test-editor"
    app.dependency_overrides[require_job_author] = lambda: None
    if legacy_jobs:
        # Populate old rows to exercise the completion and read paths on upgraded databases.
        @app.post("/test/legacy-jobs", status_code=201, include_in_schema=False)
        async def fixture_legacy_job(data: JobCreate, request: Request):
            return await app.state.job_service.create(data, request)

    return app
