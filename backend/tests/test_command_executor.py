import asyncio
import subprocess
import sys
from dataclasses import replace
from unittest.mock import AsyncMock

import pytest
from conftest import create_editor_app
from jsonschema import ValidationError

from camera_path.agent import command_executor
from camera_path.agent.command_executor import CommandAccess, CommandPermissionError
from camera_path.agent.command_registry import COMMANDS, CommandCaller
from camera_path.config import Settings
from camera_path.models import Anchor, ChatHistoryMessage, MotionProfileUpdate, Project
from camera_path.repositories import RevisionConflictError


def test_executor_imports_without_the_model_provider():
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            "import sys; sys.modules['openai'] = None; "
            "from camera_path.agent.command_executor import CommandExecutor",
        ],
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert result.returncode == 0, result.stderr


@pytest.fixture
async def project_commands(tmp_path):
    app = create_editor_app(
        Settings(
            _env_file=None,
            database_url=f"sqlite+aiosqlite:///{tmp_path / 'commands.sqlite3'}",
            library_directory=tmp_path / "library",
        )
    )
    repository = app.state.project_repository
    anchor = Anchor(label="Start", surface_position=(0, 0, 0))
    project = await repository.create(
        Project(
            anchors={anchor.id: anchor},
            chat_history=[ChatHistoryMessage(role="user", content="Private conversation")],
        )
    )
    try:
        yield app.state, project
    finally:
        await repository.close()


async def test_chat_and_mcp_dispatch_the_same_commands(project_commands, monkeypatch):
    state, project = project_commands
    executor = state.command_executor
    assert state.trajectory_agent.commands is executor
    chat = CommandAccess(CommandCaller.CHAT, project.id, can_write=True)
    mcp = CommandAccess(CommandCaller.MCP, project.id, can_write=True)
    chat_commands = {command.name: command for command in executor.available(chat)}
    mcp_commands = {command.name: command for command in executor.available(mcp)}
    assert set(mcp_commands) == {"get_project_state", "set_default_speed"}
    spies = {name: AsyncMock(wraps=definition.handler) for name, definition in mcp_commands.items()}
    for name, definition in mcp_commands.items():
        assert definition is chat_commands[name]
    monkeypatch.setattr(
        command_executor,
        "COMMANDS",
        {
            **COMMANDS,
            **{name: replace(mcp_commands[name], handler=spy) for name, spy in spies.items()},
        },
    )
    advertised = {tool["name"]: tool for tool in state.trajectory_agent.available_tools(chat)}
    for name, definition in mcp_commands.items():
        assert advertised[name]["parameters"] is definition.input_schema

    initial = await executor.execute(mcp, project.id, "get_project_state", {})
    assert initial.revision == project.revision
    assert initial.output["project_id"] == project.id
    assert initial.output["anchors"] == [anchor.model_dump() for anchor in project.anchors.values()]
    assert "chat_history" not in initial.output
    draft, revision, staged = await executor.execute_chat(
        chat,
        project,
        project.revision,
        "set_default_speed",
        '{"speed":3}',
        message_id="unused",
        request=None,
    )
    _, _, preview = await executor.execute_chat(
        chat, draft, revision, "get_project_state", "{}", message_id="unused", request=None
    )
    assert preview["motion_profile"]["default_speed"] == 3
    assert revision == project.revision
    assert (await state.project_service.get_project(project.id)).motion_profile.default_speed == 1

    result = await executor.execute(
        mcp, project.id, "set_default_speed", {"speed": 3}, expected_revision=initial.revision
    )
    assert result.output == staged == {"status": "ok", "id": None}
    assert result.revision == project.revision + 1
    assert spies["get_project_state"].await_count == 2
    assert spies["set_default_speed"].await_count == 2
    saved = await state.project_service.get_project(project.id)
    assert saved.motion_profile.default_speed == 3
    assert saved.chat_history == project.chat_history

    reverted = await executor.execute(
        mcp,
        project.id,
        "set_default_speed",
        {"speed": initial.output["motion_profile"]["default_speed"]},
        expected_revision=result.revision,
    )
    saved = await state.project_service.get_project(project.id)
    assert saved.revision == reverted.revision == result.revision + 1
    assert saved.motion_profile == project.motion_profile
    assert all(
        not call.args[0].chat_history
        for spy in spies.values()
        for call in spy.await_args_list
        if call.args[3] is None
    )


async def test_project_commands_require_scope_permissions_and_valid_arguments(project_commands):
    state, project = project_commands
    executor = state.command_executor
    other = await state.project_repository.create(Project())
    access = CommandAccess(CommandCaller.MCP, project.id, can_write=True, allow_destructive=True)
    read_only = replace(access, can_write=False)
    args = {"speed": 2}

    assert [command.name for command in executor.available(read_only)] == ["get_project_state"]
    with pytest.raises(CommandPermissionError, match="different project"):
        await executor.execute(access, other.id, "get_project_state", {})
    with pytest.raises(CommandPermissionError, match="different project"):
        await executor.execute(
            access, other.id, "set_default_speed", args, expected_revision=other.revision
        )
    with pytest.raises(CommandPermissionError, match="write permission"):
        await executor.execute(
            read_only, project.id, "set_default_speed", args, expected_revision=project.revision
        )
    for command in ("delete_anchor", "submit_job", "create_library_asset", "create_spline"):
        with pytest.raises(CommandPermissionError, match="unavailable to this caller"):
            await executor.execute(access, project.id, command, {})
    for invalid in ({}, {"speed": -1}, {"speed": "2"}, {"speed": 2, "project_id": other.id}):
        with pytest.raises(ValidationError):
            await executor.execute(
                access, project.id, "set_default_speed", invalid, expected_revision=project.revision
            )
    with pytest.raises(ValueError, match="Out of range float"):
        await executor.execute(
            access,
            project.id,
            "set_default_speed",
            {"speed": float("inf")},
            expected_revision=project.revision,
        )
    with pytest.raises(RevisionConflictError, match="expected project revision is required"):
        await executor.execute(access, project.id, "set_default_speed", args)
    with pytest.raises(RevisionConflictError, match="must be a non-negative integer"):
        await executor.execute(
            access, project.id, "set_default_speed", args, expected_revision=False
        )

    assert await state.project_repository.get(project.id) == project
    assert await state.project_repository.get(other.id) == other


async def test_concurrent_commands_reject_stale_writes_without_replaying(
    project_commands, monkeypatch
):
    state, project = project_commands
    access = CommandAccess(CommandCaller.MCP, project.id, can_write=True)
    executor = state.command_executor
    ready_to_commit = asyncio.Barrier(2)
    save = state.trajectory_service.save_project_draft

    async def save_after_both_commands_pass_validation(draft, revision, **kwargs):
        await asyncio.wait_for(ready_to_commit.wait(), timeout=5)
        return await save(draft, revision, **kwargs)

    monkeypatch.setattr(
        state.trajectory_service, "save_project_draft", save_after_both_commands_pass_validation
    )

    async def set_speed(speed):
        return await executor.execute(
            access,
            project.id,
            "set_default_speed",
            {"speed": speed},
            expected_revision=project.revision,
        )

    results = await asyncio.gather(set_speed(2), set_speed(3), return_exceptions=True)
    for speed, result in zip((2, 3), results, strict=True):
        if isinstance(result, RevisionConflictError):
            continue
        saved = await state.project_repository.get(project.id)
        assert saved.motion_profile.default_speed == speed
        assert saved.revision == result.revision == project.revision + 1
    assert sum(isinstance(result, RevisionConflictError) for result in results) == 1

    chat = CommandAccess(CommandCaller.CHAT, project.id, can_write=True)
    with pytest.raises(RevisionConflictError):
        await executor.execute_chat(
            chat,
            project,
            project.revision,
            "set_default_speed",
            '{"speed":9}',
            message_id="stale",
            request=None,
        )


async def test_anchor_delete_checks_revision_after_chat_draft_flush(project_commands, monkeypatch):
    state, project = project_commands
    original = state.trajectory_service.save_agent_draft

    async def flush_then_edit(draft, revision):
        saved = await original(draft, revision)
        await state.timeline_service.update_motion_profile(
            project.id, MotionProfileUpdate(default_speed=4)
        )
        return saved

    monkeypatch.setattr(state.trajectory_service, "save_agent_draft", flush_then_edit)
    anchor_id = next(iter(project.anchors))
    chat = CommandAccess(CommandCaller.CHAT, project.id, can_write=True, allow_destructive=True)
    with pytest.raises(RevisionConflictError):
        await state.command_executor.execute_chat(
            chat,
            project,
            project.revision,
            "delete_anchor",
            f'{{"id":"{anchor_id}"}}',
            message_id="stale",
            request=None,
        )
    saved = await state.project_repository.get(project.id)
    assert anchor_id in saved.anchors
    assert saved.motion_profile.default_speed == 4
