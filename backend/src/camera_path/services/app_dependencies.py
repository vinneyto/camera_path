"""Provider-independent dependencies supplied to the core application factory."""

from collections.abc import Awaitable, Callable
from dataclasses import dataclass

from camera_path.repositories import ProjectRepository
from camera_path.services.library_storage import LibraryStorage
from camera_path.services.second_factor import SecondFactorProvider
from camera_path.services.telegram_bot import TelegramBot


@dataclass(frozen=True)
class AppDependencies:
    repository: ProjectRepository
    owns_repository: bool
    library_storage: LibraryStorage
    second_factor: SecondFactorProvider | None
    image_generate: Callable[..., Awaitable[bytes]] | None = None
    image_job_settings: dict | None = None
    telegram_bot: TelegramBot | None = None
