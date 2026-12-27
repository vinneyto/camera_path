"""Installation-owned settings for the isolated Hermes comment agent only."""

from contextlib import suppress
from dataclasses import dataclass
from typing import Annotated, Literal, get_args

from cryptography.fernet import Fernet, InvalidToken
from pydantic import AfterValidator, BaseModel, ConfigDict, Field, SecretStr, field_validator
from pydantic.json_schema import SkipJsonSchema
from sqlalchemy import delete, select
from sqlalchemy.dialects.sqlite import insert
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from camera_path.persistence.records import (
    HermesCommentProviderRecord as Metadata,
)
from camera_path.persistence.records import (
    HermesCommentProviderSecretRecord as Credential,
)

AgentProviderModel = Literal["gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"]
DEFAULT_MODEL: AgentProviderModel = "gpt-6.2-sol"
ProbeStatus = Literal["connected", "missing_key", "connection_failed", "runtime_unavailable"]
SETTINGS_ID = 1
MAX_API_KEY_LENGTH = 4096


def _validate_key(value: SecretStr) -> SecretStr:
    raw = value.get_secret_value()
    if not 1 <= len(raw) <= MAX_API_KEY_LENGTH or any(not 33 <= ord(c) <= 126 for c in raw):
        raise ValueError("Invalid API key format")
    return value


APIKey = Annotated[
    SecretStr, Field(min_length=1, max_length=MAX_API_KEY_LENGTH), AfterValidator(_validate_key)
]


class AgentProviderSettings(BaseModel):
    provider: Literal["openai"]
    model: AgentProviderModel
    reasoning_effort: Literal["medium"]
    has_api_key: bool


class AgentProviderUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    model: AgentProviderModel
    api_key: APIKey | None = Field(
        default=None, description="Omit to keep the saved key; null removes it."
    )


class AgentProviderTestRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    model: AgentProviderModel
    api_key: APIKey | SkipJsonSchema[None] = Field(
        default_factory=lambda: None, description="Omit to test with the saved key."
    )

    @field_validator("api_key")
    @classmethod
    def no_explicit_null(cls, value: SecretStr | None) -> SecretStr:
        if value is None:
            raise ValueError("Omit the API key to use the saved key")
        return value


class AgentProviderTestResult(BaseModel):
    status: ProbeStatus


@dataclass(frozen=True)
class ManagedProviderSnapshot:
    model: AgentProviderModel
    api_key: SecretStr | None


class ProviderSettingsUnavailable(Exception):
    """The master key or persisted settings cannot be used; never fall back."""


class AgentProviderStore:
    def __init__(self, sessions: async_sessionmaker[AsyncSession], master_key: SecretStr | None):
        self.sessions = sessions
        self.configured = master_key is not None
        self._fernet = None
        if master_key is not None:
            # Invalid and absent keys are operational failures, not request errors.
            with suppress(ValueError):
                self._fernet = Fernet(master_key.get_secret_value().encode("ascii"))

    def require_encryption(self) -> Fernet:
        if self._fernet is None:
            raise ProviderSettingsUnavailable
        return self._fernet

    async def record_managed_mode(self) -> None:
        if self.configured:
            # An explicitly managed installation never silently reverts to a
            # legacy environment route if its master key is later removed.
            async with self.sessions.begin() as session:
                await session.execute(
                    insert(Metadata)
                    .values(id=SETTINGS_ID, model=DEFAULT_MODEL)
                    .on_conflict_do_nothing(index_elements=[Metadata.id])
                )

    async def uses_managed_settings(self) -> bool:
        if self.configured:
            return True
        async with self.sessions() as session:
            return (
                await session.scalar(select(Metadata.id).where(Metadata.id == SETTINGS_ID))
                is not None
            )

    @staticmethod
    async def _read(session: AsyncSession) -> tuple[AgentProviderModel, bytes | None] | None:
        # One statement, one snapshot: never pair a new model with an old key.
        row = (
            await session.execute(
                select(Metadata.model, Credential.ciphertext)
                .outerjoin(Credential, Metadata.id == Credential.id)
                .where(Metadata.id == SETTINGS_ID)
            )
        ).one_or_none()
        if row is None:
            return None
        model, ciphertext = row
        if model not in get_args(AgentProviderModel):
            raise ProviderSettingsUnavailable
        return model, ciphertext

    @staticmethod
    def _public(model: AgentProviderModel, ciphertext: bytes | None) -> AgentProviderSettings:
        return AgentProviderSettings(
            provider="openai",
            model=model,
            reasoning_effort="medium",
            has_api_key=ciphertext is not None,
        )

    async def get(self) -> AgentProviderSettings:
        self.require_encryption()
        async with self.sessions() as session:
            return self._public(*(await self._read(session) or (DEFAULT_MODEL, None)))

    async def update(self, data: AgentProviderUpdate) -> AgentProviderSettings:
        fernet = self.require_encryption()
        ciphertext = (
            fernet.encrypt(data.api_key.get_secret_value().encode("ascii"))
            if data.api_key
            else None
        )
        async with self.sessions.begin() as session:
            # SQLite serializes writers from the first upsert. Omission does not
            # read and re-write the ciphertext, even under concurrent replacement.
            await session.execute(
                insert(Metadata)
                .values(id=SETTINGS_ID, model=data.model)
                .on_conflict_do_update(index_elements=[Metadata.id], set_={"model": data.model})
            )
            if "api_key" in data.model_fields_set:
                if ciphertext is None:
                    await session.execute(delete(Credential).where(Credential.id == SETTINGS_ID))
                else:
                    await session.execute(
                        insert(Credential)
                        .values(id=SETTINGS_ID, ciphertext=ciphertext)
                        .on_conflict_do_update(
                            index_elements=[Credential.id], set_={"ciphertext": ciphertext}
                        )
                    )
            result = await self._read(session)
        assert result is not None  # The upsert above owns this singleton.
        return self._public(*result)

    async def snapshot_for_turn(self) -> ManagedProviderSnapshot | None:
        async with self.sessions() as session:
            row = await self._read(session)
        if row is None and not self.configured:
            # Only the existing explicit operator pathway may use environment credentials.
            return None
        model, ciphertext = row or (DEFAULT_MODEL, None)
        return ManagedProviderSnapshot(model, self._decrypt(ciphertext))

    async def snapshot_for_test(self, data: AgentProviderTestRequest) -> ManagedProviderSnapshot:
        self.require_encryption()
        if data.api_key is not None:
            return ManagedProviderSnapshot(data.model, data.api_key)
        async with self.sessions() as session:
            _, ciphertext = await self._read(session) or (DEFAULT_MODEL, None)
        return ManagedProviderSnapshot(data.model, self._decrypt(ciphertext))

    def _decrypt(self, ciphertext: bytes | None) -> SecretStr | None:
        fernet = self.require_encryption()
        if ciphertext is None:
            return None
        try:
            return _validate_key(SecretStr(fernet.decrypt(ciphertext).decode("ascii")))
        except (InvalidToken, ValueError):
            raise ProviderSettingsUnavailable from None
