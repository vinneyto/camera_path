"""Project-scoped bearer keys issued only by the local operator CLI."""

import re
import secrets
from dataclasses import dataclass, field
from hashlib import sha256
from typing import Literal
from uuid import uuid4

from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from camera_path.agent.command_executor import CommandAccess, CommandPermissionError
from camera_path.agent.command_registry import CommandCaller
from camera_path.persistence.records import McpKeyRecord, ProjectRecord
from camera_path.repositories import ProjectNotFoundError

KEY_PREFIX = "cpmcp_"
KEY_PATTERN = re.compile(r"cpmcp_[A-Za-z0-9_-]{43}")


@dataclass(frozen=True)
class IssuedMcpKey:
    id: str
    project_id: str
    name: str
    can_write: bool
    token: str = field(repr=False)
    scene_read: bool = False
    scene_write: bool = False


class McpCredentials:
    def __init__(self, sessions: async_sessionmaker[AsyncSession]) -> None:
        self.sessions = sessions

    async def issue(
        self,
        project_id: str,
        name: str,
        *,
        can_write: bool = False,
        scene_read: bool = False,
        scene_write: bool = False,
    ) -> IssuedMcpKey:
        name = name.strip()
        if not 1 <= len(name) <= 100:
            raise ValueError("Key name must contain 1–100 characters")
        token = KEY_PREFIX + secrets.token_urlsafe(32)
        key = IssuedMcpKey(
            str(uuid4()), project_id, name, can_write, token, scene_read or scene_write, scene_write
        )
        async with self.sessions.begin() as session:
            if await session.get(ProjectRecord, project_id) is None:
                raise ProjectNotFoundError(project_id)
            session.add(
                McpKeyRecord(
                    id=key.id,
                    project_id=project_id,
                    name=name,
                    digest=sha256(token.encode("ascii")).hexdigest(),
                    can_write=can_write,
                    scene_read=key.scene_read,
                    scene_write=key.scene_write,
                )
            )
        return key

    async def revoke(self, key_id: str) -> None:
        async with self.sessions.begin() as session:
            await session.execute(delete(McpKeyRecord).where(McpKeyRecord.id == key_id))

    @staticmethod
    async def require_write_grant(
        session: AsyncSession,
        *,
        access: CommandAccess,
        grant: Literal["can_write", "scene_write"],
    ) -> None:
        """Recheck the exact key once the caller owns the scene write transaction."""
        if access.caller is not CommandCaller.MCP or access.mcp_key_id is None:
            raise CommandPermissionError("MCP write permission required")
        # The project revision UPDATE already holds SQLite's writer lock.
        # On databases with row locks, keep revocation serialized with this write.
        key_id = await session.scalar(
            select(McpKeyRecord.id)
            .where(
                McpKeyRecord.id == access.mcp_key_id,
                McpKeyRecord.project_id == access.project_id,
                getattr(McpKeyRecord, grant).is_(True),
            )
            .with_for_update()
        )
        if key_id is None:
            raise CommandPermissionError("MCP write permission no longer granted")

    async def authenticate(self, token: str) -> CommandAccess | None:
        if not KEY_PATTERN.fullmatch(token):
            return None
        async with self.sessions() as session:
            grant = (
                await session.execute(
                    select(
                        McpKeyRecord.id,
                        McpKeyRecord.project_id,
                        McpKeyRecord.can_write,
                        McpKeyRecord.scene_read,
                        McpKeyRecord.scene_write,
                    ).where(McpKeyRecord.digest == sha256(token.encode("ascii")).hexdigest())
                )
            ).one_or_none()
        if grant is None:
            return None
        return CommandAccess(
            CommandCaller.MCP,
            grant.project_id,
            grant.can_write,
            scene_read=grant.scene_read,
            scene_write=grant.scene_write,
            mcp_key_id=grant.id,
        )
