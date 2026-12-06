from camera_path.api import create_app
from camera_path.routers.auth import require_editor
from camera_path.routers.jobs import require_job_author


def create_editor_app(*args, **kwargs):
    """Existing business-operation tests run as an editor, with auth tested separately."""
    app = create_app(*args, **kwargs)
    app.dependency_overrides[require_editor] = lambda: "test-editor"
    app.dependency_overrides[require_job_author] = lambda: None
    return app
