"""Authorize, validate and dispatch Camera Path commands."""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any

from fastapi import HTTPException, Request
from jsonschema import ValidationError, validate

from camera_path.agent.command_registry import (
    COMMANDS,
    ChatCommandContext,
    CommandCaller,
    CommandDefinition,
    CommandEffect,
    SceneStateReader,
)
from camera_path.agent.scene_tools import SceneAgentTools
from camera_path.models import Project
from camera_path.repositories import ProjectNotFoundError, ProjectRepository
from camera_path.repositories.exceptions import ReferenceConflictError
from camera_path.services.api_keys import DESTRUCTIVE_PERMISSION_REQUIRED
from camera_path.services.library_metadata import LibraryError
from camera_path.services.revisions import WriteAuthorization, require_project_revision
from camera_path.services.trajectory import TrajectoryService


class CommandPermissionError(PermissionError):
    pass


@dataclass(frozen=True)
class CommandAccess:
    """Trusted project grant created by the authenticated caller's server adapter."""

    caller: CommandCaller
    project_id: str
    can_write: bool
    allow_destructive: bool = False
    scene_read: bool = False
    scene_write: bool = False
    mcp_key_id: str | None = None


@dataclass(frozen=True)
class CommandResult:
    revision: int
    output: dict[str, Any]


class CommandExecutor:
    def __init__(
        self,
        repository: ProjectRepository,
        trajectory_service: TrajectoryService,
        scene: SceneAgentTools | None = None,
        *,
        read_scene: SceneStateReader | None = None,
    ) -> None:
        self.repository = repository
        self.trajectory_service = trajectory_service
        self.scene = scene
        if read_scene is None and scene is not None:
            read_scene = scene.state
        self.read_scene = read_scene

    def _check_command(self, access: CommandAccess, command: CommandDefinition) -> None:
        if access.caller not in command.callers:
            raise CommandPermissionError("Command is unavailable to this caller")
        if command.effect is not CommandEffect.READ and not access.can_write:
            raise CommandPermissionError("Project write permission required")
        if command.effect is CommandEffect.DESTRUCTIVE and not access.allow_destructive:
            raise CommandPermissionError(DESTRUCTIVE_PERMISSION_REQUIRED)
        if command.needs_scene and self.scene is None:
            raise CommandPermissionError("Scene commands are unavailable")

    def available(self, access: CommandAccess) -> list[CommandDefinition]:
        commands = []
        for command in COMMANDS.values():
            try:
                self._check_command(access, command)
            except CommandPermissionError:
                continue
            commands.append(command)
        return commands

    def _authorize(
        self, access: CommandAccess, caller: CommandCaller, project_id: str, name: str
    ) -> CommandDefinition:
        if access.caller is not caller:
            raise CommandPermissionError("Command grant is for a different caller")
        if access.project_id != project_id:
            raise CommandPermissionError("Command grant is for a different project")
        command = COMMANDS.get(name)
        if command is None:
            raise ValueError(f"unknown tool: {name}")
        self._check_command(access, command)
        return command

    async def _dispatch(
        self,
        command: CommandDefinition,
        project: Project,
        arguments: dict[str, Any],
        chat: ChatCommandContext | None = None,
    ) -> tuple[Project, dict[str, Any]]:
        # Stage local writes on a copy so a failed handler leaves the draft intact.
        if command.effect is not CommandEffect.READ and not command.needs_scene:
            project = project.model_copy(deep=True)
        return project, await command.handler(project, arguments, self.read_scene, chat)

    @staticmethod
    def _validate(command: CommandDefinition, arguments: Any) -> None:
        # Python's JSON decoder can accept NaN and Infinity, which are not JSON numbers.
        json.dumps(arguments, allow_nan=False)
        validate(arguments, command.input_schema)

    async def execute(
        self,
        access: CommandAccess,
        project_id: str,
        name: str,
        arguments: dict[str, Any],
        *,
        expected_revision: int | None = None,
        authorize_write: WriteAuthorization | None = None,
    ) -> CommandResult:
        """Execute one project-scoped command without opening a chat turn."""
        command = self._authorize(access, CommandCaller.MCP, project_id, name)
        self._validate(command, arguments)
        project = await self.repository.get(project_id, include_chat=False)
        revision = project.revision
        is_write = command.effect is not CommandEffect.READ
        if is_write:
            require_project_revision(expected_revision, revision)
        project, output = await self._dispatch(command, project, arguments)
        if is_write:
            # The existing persistence service performs an atomic revision check at commit.
            project = await self.trajectory_service.save_project_draft(
                project, revision, authorize_write=authorize_write
            )
        else:
            # The scene and trajectory are read separately. Refuse a mixed-revision snapshot.
            current = await self.repository.get_metadata(project_id)
            require_project_revision(revision, current.revision)
        return CommandResult(project.revision, output)

    async def execute_chat(
        self,
        access: CommandAccess,
        draft: Project,
        expected_revision: int,
        name: str,
        raw_arguments: str,
        *,
        message_id: str,
        request: Request | None,
    ) -> tuple[Project, int, dict[str, Any]]:
        flushed = False
        try:
            command = self._authorize(access, CommandCaller.CHAT, draft.id, name)
            arguments = json.loads(raw_arguments)
            self._validate(command, arguments)
            if command.effect is not CommandEffect.READ:
                require_project_revision(expected_revision, draft.revision)
                if command.needs_scene:
                    # Apply pending trajectory edits before durable scene operations.
                    draft = await self.trajectory_service.save_agent_draft(draft, expected_revision)
                    expected_revision = draft.revision
                    flushed = True
                else:
                    current = await self.repository.get_metadata(draft.id)
                    require_project_revision(expected_revision, current.revision)
            chat = ChatCommandContext(message_id, request, access.allow_destructive, self.scene)
            draft, output = await self._dispatch(command, draft, arguments, chat)
        except ProjectNotFoundError:
            raise
        except (
            CommandPermissionError,
            HTTPException,
            KeyError,
            LibraryError,
            ReferenceConflictError,
            TypeError,
            ValidationError,
            ValueError,
        ) as error:
            output = {"status": "error", "error": str(getattr(error, "detail", error))}
        if flushed:
            # Durable operations may change the scene or link a job to the message.
            draft = await self.repository.get(draft.id)
            expected_revision = draft.revision
        return draft, expected_revision, output
