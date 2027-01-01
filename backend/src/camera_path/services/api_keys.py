"""Issue role-scoped bearer keys and authenticate them by digest."""

import secrets
from contextlib import asynccontextmanager
from dataclasses import dataclass
from typing import Annotated, Literal, Self
from uuid import UUID, uuid4

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator
from sqlalchemy import delete, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.persistence.api_keys import ApiKeyRecord, LocalAgentKeyRecord
from camera_path.persistence.records import EditorRecord
from camera_path.repositories.auth import EDITOR_ID
from camera_path.services.auth import AuthService

API_KEY_PREFIX = "cpkey_"
API_KEY_TTL = 30 * 86400
DESTRUCTIVE_PERMISSION_REQUIRED = "This agent key cannot perform destructive operations"
ApiKeyRole = Literal["agent", "worker"]


class ApiKeyCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)]
    role: ApiKeyRole
    allow_destructive: bool = False

    @model_validator(mode="after")
    def validate_permissions(self) -> Self:
        if self.role == "worker" and self.allow_destructive:
            raise ValueError("Destructive permissions apply to agent keys only")
        return self


class ApiKeySummary(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    name: str
    role: ApiKeyRole
    created_at: int
    expires_at: int
    allow_destructive: bool


class ApiKeyIssued(ApiKeySummary):
    api_key: str = Field(repr=False)


class LocalAgentEditorRequired(Exception):
    pass


@dataclass(frozen=True)
class ApprovedLocalAgent:
    key_id: str
    uid: int
    user_id: str


@dataclass(frozen=True)
class AgentKeyPrincipal:
    user_id: str
    allow_destructive: bool
    key_id: str


class ApiKeyService:
    def __init__(self, editor_auth: AuthService) -> None:
        self.editor_auth = editor_auth
        self.repository = editor_auth.repository

    def _digest(self, key: str) -> str:
        return self.editor_auth.digest(f"api-key:{key}")

    @staticmethod
    def _for_current_editor(column):
        return (
            select(column)
            .join(EditorRecord, EditorRecord.credential_version == ApiKeyRecord.credential_version)
            .where(EditorRecord.id == EDITOR_ID)
        )

    async def list(self) -> list[ApiKeySummary]:
        async with self.repository.sessions() as session:
            keys = await session.scalars(
                self._for_current_editor(ApiKeyRecord).order_by(
                    ApiKeyRecord.created_at.desc(), ApiKeyRecord.id
                )
            )
            return [ApiKeySummary.model_validate(key) for key in keys]

    @asynccontextmanager
    async def _editor_mutation(self, editor_token: str | None):
        _, session_id = await self.editor_auth.principal(editor_token)
        async with self.repository.sessions.begin() as session:
            await self.repository.lock_editor(session)
            editor = await self.repository.editor(session)
            active = await self.repository.active_session(session, session_id)
            if editor is None or active is None or active.expires_at <= self.editor_auth.now():
                raise self.editor_auth.unauthorized()
            yield session, editor

    def _new_key(self, editor: EditorRecord, data: ApiKeyCreate) -> tuple[ApiKeyRecord, str]:
        token = f"{API_KEY_PREFIX}{secrets.token_urlsafe(32)}"
        now = self.editor_auth.now()
        key = ApiKeyRecord(
            id=str(uuid4()),
            name=data.name,
            role=data.role,
            digest=self._digest(token),
            credential_version=editor.credential_version,
            created_at=now,
            expires_at=now + API_KEY_TTL,
            allow_destructive=data.allow_destructive,
        )
        return key, token

    async def issue(self, editor_token: str | None, data: ApiKeyCreate) -> ApiKeyIssued:
        async with self._editor_mutation(editor_token) as (session, editor):
            key, token = self._new_key(editor, data)
            session.add(key)
        return ApiKeyIssued(**ApiKeySummary.model_validate(key).model_dump(), api_key=token)

    @staticmethod
    def _local_agent_key_ids(uid: int):
        return select(LocalAgentKeyRecord.api_key_id).where(LocalAgentKeyRecord.uid == uid)

    async def remove_local_agent_destructive_permission(self, uid: int) -> None:
        """Retire the issuer's grant without affecting other keys or their TTL."""
        async with self.repository.sessions.begin() as session:
            await self.repository.lock_editor(session)
            await session.execute(
                update(ApiKeyRecord)
                .where(ApiKeyRecord.id.in_(self._local_agent_key_ids(uid)))
                .values(allow_destructive=False)
            )

    async def issue_local_agent(self, uid: int, *, allow_destructive: bool = False) -> str:
        """Rotate the key for a verified UID using trusted issuer-side permissions."""
        async with self.repository.sessions.begin() as session:
            await self.repository.lock_editor(session)
            editor = await self.repository.editor(session)
            if editor is None or editor.temporary_password_expires_at is not None:
                raise LocalAgentEditorRequired
            # Deleting the old key removes its local association via the foreign key.
            await session.execute(
                delete(ApiKeyRecord).where(ApiKeyRecord.id.in_(self._local_agent_key_ids(uid)))
            )
            key, token = self._new_key(
                editor,
                ApiKeyCreate(
                    name=f"Local agent (UID {uid})",
                    role="agent",
                    allow_destructive=allow_destructive,
                ),
            )
            session.add(key)
            await session.flush()
            session.add(LocalAgentKeyRecord(uid=uid, api_key_id=key.id))
        return token

    async def revoke(self, editor_token: str | None, key_id: UUID) -> None:
        async with self._editor_mutation(editor_token) as (session, editor):
            await session.execute(
                delete(ApiKeyRecord).where(
                    ApiKeyRecord.id == str(key_id),
                    ApiKeyRecord.credential_version == editor.credential_version,
                )
            )

    async def principal(self, token: str, role: ApiKeyRole) -> str:
        return (await self._authenticate(token, role)).id

    async def agent_allows_destructive(self, token: str) -> bool:
        return (await self.agent_principal(token)).allow_destructive

    async def agent_principal(
        self, token: str, *, session: AsyncSession | None = None
    ) -> AgentKeyPrincipal:
        if session is None:
            async with self.repository.sessions() as owned_session:
                return await self.agent_principal(token, session=owned_session)
        query = self._active_key(token, "agent").add_columns(EditorRecord.user_id)
        row = (await session.execute(query)).one_or_none()
        if row is None:
            raise self.editor_auth.unauthorized()
        key, user_id = row
        return AgentKeyPrincipal(user_id, key.allow_destructive, key.id)

    def _active_key(self, token: str, role: ApiKeyRole):
        if not token.startswith(API_KEY_PREFIX) or len(token) != len(API_KEY_PREFIX) + 43:
            raise self.editor_auth.unauthorized()
        return self._for_current_editor(ApiKeyRecord).where(
            ApiKeyRecord.digest == self._digest(token),
            ApiKeyRecord.role == role,
            ApiKeyRecord.expires_at > self.editor_auth.now(),
        )

    async def approved_local_agent(self, token: str) -> ApprovedLocalAgent:
        """Require the operator's grant on the exact active key bound to a local UID."""
        return await self._local_agent(token, approved_only=True)

    async def local_comment_client(self, token: str, *, destructive: bool) -> ApprovedLocalAgent:
        """Use the existing local issuer binding without elevating unrelated client routes."""
        return await self._local_agent(token, destructive=destructive)

    async def _local_agent(
        self, token: str, *, approved_only: bool = False, destructive: bool = False
    ) -> ApprovedLocalAgent:
        query = (
            self._active_key(token, "agent")
            .join(LocalAgentKeyRecord, LocalAgentKeyRecord.api_key_id == ApiKeyRecord.id)
            .add_columns(LocalAgentKeyRecord.uid, EditorRecord.user_id)
        )
        if approved_only:
            query = query.where(ApiKeyRecord.allow_destructive.is_(True))
        async with self.repository.sessions() as session:
            row = (await session.execute(query)).one_or_none()
            if row is None:
                raise self.editor_auth.unauthorized()
            key, uid, user_id = row
            if destructive:
                require_destructive_permission(key.allow_destructive)
            return ApprovedLocalAgent(key.id, uid, user_id)

    async def _authenticate(self, token: str, role: ApiKeyRole) -> ApiKeyRecord:
        async with self.repository.sessions() as session:
            key = await session.scalar(self._active_key(token, role))
            if key is None:
                raise self.editor_auth.unauthorized()
            return key


def require_destructive_permission(allow_destructive: bool) -> None:
    if not allow_destructive:
        raise HTTPException(403, DESTRUCTIVE_PERMISSION_REQUIRED)
