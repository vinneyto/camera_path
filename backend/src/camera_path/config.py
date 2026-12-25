import re
from pathlib import Path
from typing import Literal

from pydantic import (
    AliasChoices,
    Field,
    FiniteFloat,
    SecretStr,
    model_validator,
)
from pydantic_settings import BaseSettings, SettingsConfigDict

DEFAULT_DATABASE_URL = f"sqlite+aiosqlite:///{Path.home() / '.camera-path' / 'camera_path.sqlite3'}"


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env", env_prefix="CAMERA_PATH_", extra="ignore", hide_input_in_errors=True
    )

    openai_api_key: SecretStr | None = Field(default=None, validation_alias="OPENAI_API_KEY")
    openai_model: str = "gpt-5.6-luna"
    openai_image_model: str = "gpt-image-1.5"
    image_generation_provider: Literal["openai", "painter", "none"] = "painter"
    painter_model: str = "black-forest-labs/FLUX.2-klein-4B"
    painter_revision: str = "e7b7dc27f91deacad38e78976d1f2b499d76a294"
    generation_default_rotation_deg: tuple[FiniteFloat, FiniteFloat, FiniteFloat] | None = None
    compile_tolerance: float = Field(default=1e-3, gt=0.0)
    database_url: str = DEFAULT_DATABASE_URL
    cli_web_url: str = "http://localhost:3000"
    cors_origins: str = "http://localhost:3000,http://127.0.0.1:3000"
    comment_event_browser_origins: str = ""
    hermes_comment_enabled: bool = False
    hermes_comment_integration_dir: Path | None = None
    hermes_comment_runtime_dir: Path | None = None
    hermes_comment_python: Path | None = None
    hermes_comment_model: str = ""
    hermes_comment_base_url: str = ""
    hermes_comment_api_key: SecretStr | None = None
    hermes_comment_timeout_seconds: int = Field(default=90, ge=5, le=300)
    library_directory: Path = Path.home() / ".camera-path" / "library"
    library_storage: Literal["local", "s3"] = Field(
        default="local", validation_alias="CAMERA_PATH_AWS_LIBRARY_STORAGE"
    )
    s3_bucket: str | None = Field(
        default=None, min_length=1, validation_alias="CAMERA_PATH_AWS_S3_BUCKET"
    )
    s3_prefix: str = Field(default="library/", validation_alias="CAMERA_PATH_AWS_S3_PREFIX")
    s3_url_ttl_seconds: int = Field(
        default=300, ge=60, le=3600, validation_alias="CAMERA_PATH_AWS_S3_URL_TTL_SECONDS"
    )
    aws_region: str | None = Field(
        default=None, validation_alias=AliasChoices("CAMERA_PATH_AWS_REGION", "AWS_REGION")
    )
    aws_default_region: str | None = Field(
        default=None,
        validation_alias=AliasChoices("CAMERA_PATH_AWS_DEFAULT_REGION", "AWS_DEFAULT_REGION"),
    )
    aws_profile: str | None = Field(
        default=None, validation_alias=AliasChoices("CAMERA_PATH_AWS_PROFILE", "AWS_PROFILE")
    )
    aws_access_key_id: SecretStr | None = Field(default=None, validation_alias="AWS_ACCESS_KEY_ID")
    aws_secret_access_key: SecretStr | None = Field(
        default=None, validation_alias="AWS_SECRET_ACCESS_KEY"
    )
    aws_session_token: SecretStr | None = Field(default=None, validation_alias="AWS_SESSION_TOKEN")
    dev_user_id: str = Field(default="dev-user", min_length=1, max_length=128)
    jwt_secret: SecretStr | None = None
    environment: Literal["development", "production"] = "development"
    auth_second_factor: Literal["email", "telegram", "authentik", "off"] = "email"
    auth_authentik_issuer: str = ""
    auth_authentik_client_id: str = ""
    auth_authentik_client_secret: SecretStr = SecretStr("")
    auth_authentik_redirect_uri: str = ""
    auth_authentik_subject: str = ""
    auth_authentik_editor: str = ""
    auth_email_delivery: Literal["smtp", "ses"] = "smtp"
    auth_email_from: str = "noreply@camerapath.dev"
    auth_smtp_host: Literal["localhost", "127.0.0.1", "::1"] = "127.0.0.1"
    auth_smtp_port: int = Field(default=1025, ge=1, le=65535)
    auth_telegram_bot_username: str | None = None
    auth_telegram_bot_token: SecretStr | None = None
    auth_telegram_transport: Literal["webhook", "polling"] = "webhook"
    auth_telegram_webhook_secret: SecretStr | None = None
    jwt_ttl_seconds: int = Field(default=28800, ge=60, le=86400)

    @model_validator(mode="after")
    def validate_s3(self) -> "Settings":
        if self.library_storage == "s3" and not self.s3_bucket:
            raise ValueError("CAMERA_PATH_AWS_S3_BUCKET is required for S3 storage")
        if bool(self.aws_access_key_id) != bool(self.aws_secret_access_key):
            raise ValueError("Set both AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY")
        if not self.s3_prefix.endswith("/") or any(
            part in {"", ".", ".."} for part in self.s3_prefix.rstrip("/").split("/")
        ):
            raise ValueError("CAMERA_PATH_AWS_S3_PREFIX must be a non-empty prefix ending in /")
        return self

    @model_validator(mode="after")
    def validate_auth(self) -> "Settings":
        from camera_path.services.auth_email import normalize_email

        if self.auth_second_factor == "email":
            self.auth_email_from = normalize_email(self.auth_email_from)
        if self.environment == "production" and (
            self.auth_second_factor == "off"
            or (self.auth_second_factor == "email" and self.auth_email_delivery != "ses")
        ):
            raise ValueError("Production requires Authentik, Telegram or email with SES")
        if self.auth_second_factor == "authentik":
            from camera_path.services.authentik_oidc import AuthentikOIDC

            self.auth_authentik_editor = normalize_email(self.auth_authentik_editor)
            AuthentikOIDC.from_settings(self)
        telegram_values = (
            self.auth_telegram_bot_username,
            self.auth_telegram_bot_token,
            self.auth_telegram_webhook_secret,
        )
        if (
            self.auth_second_factor == "telegram"
            or self.auth_telegram_transport == "polling"
            or any(telegram_values)
        ):
            username, token, webhook_secret = telegram_values
            if (
                not username
                or not re.fullmatch(r"[A-Za-z0-9_]{5,32}", username)
                or not username.lower().endswith("bot")
                or not token
                or not re.fullmatch(r"[0-9]+:[A-Za-z0-9_-]{20,}", token.get_secret_value())
            ):
                raise ValueError("Configure the Telegram bot username and token")
            if self.auth_telegram_transport == "webhook" and (
                not webhook_secret
                or not re.fullmatch(r"[A-Za-z0-9_-]{32,256}", webhook_secret.get_secret_value())
            ):
                raise ValueError("Configure the Telegram bot webhook secret")
        return self

    @property
    def cors_origin_list(self) -> list[str]:
        return [origin.strip() for origin in self.cors_origins.split(",") if origin.strip()]


settings = Settings()
