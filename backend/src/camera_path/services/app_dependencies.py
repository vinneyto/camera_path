"""Provider-independent dependencies supplied to the core application factory."""

from collections.abc import Awaitable, Callable
from dataclasses import dataclass

from camera_path.repositories import ProjectRepository
from camera_path.services.auth_email import AuthEmailSender
from camera_path.services.library_storage import LibraryStorage


@dataclass(frozen=True)
class AppDependencies:
    repository: ProjectRepository
    owns_repository: bool
    library_storage: LibraryStorage
    email_sender: AuthEmailSender | None
    image_generate: Callable[..., Awaitable[bytes]] | None = None
    image_job_settings: dict | None = None
