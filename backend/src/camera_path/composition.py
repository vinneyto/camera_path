"""Configure infrastructure around the provider-independent application factory."""

from collections.abc import Callable
from functools import wraps

from fastapi import FastAPI

from camera_path.config import Settings, settings
from camera_path.dev.library_storage import LocalLibraryStorage
from camera_path.repositories import ProjectRepository
from camera_path.services.app_dependencies import AppDependencies
from camera_path.services.auth_email import AuthEmailSender
from camera_path.services.library_storage import LibraryStorage
from camera_path.services.second_factor import EmailSecondFactor, SecondFactorProvider
from camera_path.services.telegram_bot import TelegramBot, TelegramSecondFactor

API_PREFIX = "/api/v1"


def make_library_storage(configured: Settings) -> LibraryStorage:
    if configured.library_storage == "s3":
        from camera_path.aws.library_storage import S3LibraryStorage

        return S3LibraryStorage.from_settings(configured)
    return LocalLibraryStorage(configured.library_directory)


def _email_sender(configured: Settings) -> AuthEmailSender:
    if configured.auth_email_delivery == "ses":
        from camera_path.aws.auth_email import SesAuthEmailSender

        return SesAuthEmailSender(configured)
    from camera_path.dev.auth_email import SmtpAuthEmailSender

    return SmtpAuthEmailSender(
        configured.auth_email_from, configured.auth_smtp_host, configured.auth_smtp_port
    )


def _second_factor(configured: Settings, bot: TelegramBot | None) -> SecondFactorProvider | None:
    match configured.auth_second_factor:
        case "email":
            return EmailSecondFactor(_email_sender(configured))
        case "telegram":
            if bot is None:
                raise ValueError("Telegram second factor requires a configured bot")
            return TelegramSecondFactor(bot)
        case "off" | "authentik":
            return None


def with_infrastructure(
    factory: Callable[[Settings, AppDependencies], FastAPI],
) -> Callable[..., FastAPI]:
    @wraps(factory)
    def configured_app(
        app_settings: Settings | None = None,
        repository: ProjectRepository | None = None,
        library_storage: LibraryStorage | None = None,
    ) -> FastAPI:
        configured = app_settings or settings
        project_repository = (
            repository if repository is not None else ProjectRepository(configured.database_url)
        )
        from camera_path.openai.image_generation import OpenAIImageGenerator

        image_key = (
            configured.openai_api_key.get_secret_value() if configured.openai_api_key else None
        )
        image_provider = configured.image_generation_provider
        image_enabled = (image_provider == "painter") or (
            image_provider == "openai" and image_key is not None
        )
        image_settings = (
            {
                "provider": image_provider,
                "model": configured.painter_model
                if image_provider == "painter"
                else configured.openai_image_model,
                "revision": configured.painter_revision if image_provider == "painter" else None,
                "width": 1024,
                "height": 1024,
                "steps": 4,
            }
            if image_enabled
            else None
        )
        telegram_bot = (
            None
            if configured.auth_second_factor == "authentik"
            else TelegramBot.from_settings(configured)
        )
        dependencies = AppDependencies(
            repository=project_repository,
            owns_repository=repository is None,
            library_storage=(
                library_storage if library_storage is not None else make_library_storage(configured)
            ),
            second_factor=_second_factor(configured, telegram_bot),
            telegram_bot=telegram_bot,
            image_generate=OpenAIImageGenerator(image_key).generate,
            image_job_settings=image_settings,
        )
        application = factory(configured, dependencies)
        if isinstance(dependencies.library_storage, LocalLibraryStorage):
            from camera_path.dev.library_routes import router as local_library_router

            application.include_router(local_library_router, prefix=API_PREFIX)
            application.openapi_schema = None
        return application

    return configured_app
