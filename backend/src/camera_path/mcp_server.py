"""Private Streamable HTTP transport for the project's scoped commands."""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from functools import partial
from typing import Any

from jsonschema import ValidationError
from mcp import types
from mcp.server import Server
from mcp.server.streamable_http_manager import StreamableHTTPSessionManager
from mcp.server.transport_security import TransportSecurityMiddleware, TransportSecuritySettings
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route
from starlette.types import Receive, Scope, Send

from camera_path.agent.command_executor import (
    CommandAccess,
    CommandExecutor,
    CommandPermissionError,
)
from camera_path.agent.command_registry import COMMANDS, CommandDefinition, CommandEffect
from camera_path.agent.scene_tools import read_scene_state
from camera_path.mcp_credentials import McpCredentials
from camera_path.mcp_scene_tools import SCENE_TOOLS, McpSceneTools
from camera_path.repositories import ProjectNotFoundError, ProjectRepository, RevisionConflictError
from camera_path.repositories.scene_object import SceneObjectRepository
from camera_path.services.trajectory import TrajectoryService

ALLOWED_TOOLS = frozenset({"get_project_state", "set_default_speed"})
logger = logging.getLogger(__name__)


def _tool(command: CommandDefinition) -> types.Tool:
    schema = command.input_schema
    properties = {
        "project_id": {"type": "string", "description": "The project assigned to this MCP key."},
        **schema["properties"],
    }
    required = ["project_id", *schema["required"]]
    read_only = command.effect is CommandEffect.READ
    if not read_only:
        properties["expected_revision"] = {
            "type": "integer",
            "minimum": 0,
            "description": "The revision returned by get_project_state.",
        }
        required.append("expected_revision")
    return types.Tool(
        name=command.name,
        description=command.description,
        inputSchema={**schema, "properties": properties, "required": required},
        annotations=types.ToolAnnotations(readOnlyHint=read_only, destructiveHint=False),
    )


def _error(code: str, detail: str) -> types.CallToolResult:
    return types.CallToolResult(
        isError=True,
        content=[types.TextContent(type="text", text=detail)],
        structuredContent={"code": code, "detail": detail},
    )


def _server(executor: CommandExecutor, scene: McpSceneTools) -> Server[dict[str, Any], Request]:
    server: Server[dict[str, Any], Request] = Server("Camera Path")

    def access() -> CommandAccess:
        request = server.request_context.request
        assert request is not None
        return request.state.command_access

    @server.list_tools()
    async def list_tools() -> types.ListToolsResult:
        return types.ListToolsResult(
            tools=[
                _tool(command)
                for command in executor.available(access())
                if command.name in ALLOWED_TOOLS
            ]
            + [tool for name, tool in SCENE_TOOLS.items() if scene.allowed(access(), name)]
        )

    # Project grants are request-local. The SDK tool cache is shared, so authorization
    # and validation happen on every call through the adapter and shared executor.
    @server.call_tool(validate_input=False)
    async def call_tool(
        name: str, arguments: dict[str, Any]
    ) -> dict[str, Any] | types.CallToolResult:
        if name in SCENE_TOOLS:
            if not scene.allowed(access(), name):
                return _error("tool_unavailable", "This tool is not available to this MCP key.")
            try:
                return await scene.execute(access(), name, arguments)
            except CommandPermissionError as error:
                return _error("forbidden", str(error))
            except ProjectNotFoundError:
                return _error("project_not_found", "Project not found.")
            except RevisionConflictError as error:
                return _error("revision_conflict", str(error))
            except KeyError:
                return _error("not_found", "Scene object or parent not found in this project.")
            except (ValidationError, ValueError, TypeError):
                return _error(
                    "invalid_arguments", "Arguments do not match the tool schema or scene."
                )
            except Exception:
                logger.exception("MCP scene command failed")
                return _error("internal_error", "The command could not be completed.")
        if name not in ALLOWED_TOOLS:
            return _error("tool_unavailable", "This tool is not available through Camera Path MCP.")
        inputs = arguments.copy()
        project_id = inputs.pop("project_id", None)
        if not isinstance(project_id, str) or not project_id:
            return _error("invalid_arguments", "project_id is required.")

        expected_revision = None
        if COMMANDS[name].effect is not CommandEffect.READ:
            expected_revision = inputs.pop("expected_revision", None)
            if type(expected_revision) is not int or expected_revision < 0:
                return _error(
                    "invalid_arguments", "expected_revision must be a non-negative integer."
                )
        try:
            result = await executor.execute(
                access(),
                project_id,
                name,
                inputs,
                expected_revision=expected_revision,
                authorize_write=partial(
                    McpCredentials.require_write_grant, access=access(), grant="can_write"
                ),
            )
        except CommandPermissionError as error:
            return _error("forbidden", str(error))
        except ProjectNotFoundError:
            return _error("project_not_found", "Project not found.")
        except RevisionConflictError as error:
            return _error("revision_conflict", str(error))
        except (ValidationError, ValueError, TypeError):
            return _error("invalid_arguments", "Arguments do not match the tool schema.")
        except Exception:
            logger.exception("MCP command failed")
            return _error("internal_error", "The command could not be completed.")
        return {**result.output, "project_id": project_id, "revision": result.revision}

    return server


class McpEndpoint:
    def __init__(
        self,
        transport: StreamableHTTPSessionManager,
        keys: McpCredentials,
        security: TransportSecuritySettings,
    ) -> None:
        self.transport = transport
        self.keys = keys
        self.security = TransportSecurityMiddleware(security)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        request = Request(scope, receive)
        if rejected := await self.security.validate_request(request):
            await rejected(scope, receive, send)
            return
        authorization = request.headers.getlist("authorization")
        grant = None
        if len(authorization) == 1:
            scheme, _, token = authorization[0].partition(" ")
            if scheme.lower() == "bearer":
                grant = await self.keys.authenticate(token)
        if grant is None:
            response = JSONResponse(
                {"detail": "A valid Camera Path MCP key is required."},
                status_code=401,
                headers={"WWW-Authenticate": "Bearer"},
            )
            await response(scope, receive, send)
            return
        request.state.command_access = grant
        await self.transport.handle_request(scope, receive, send)


def create_mcp_app(database_url: str, compile_tolerance: float = 1e-3) -> Starlette:
    repository = ProjectRepository(database_url)
    scene_repository = SceneObjectRepository(repository.session_factory)
    executor = CommandExecutor(
        repository,
        TrajectoryService(repository, compile_tolerance),
        read_scene=partial(read_scene_state, scene_repository),
    )
    transport = StreamableHTTPSessionManager(
        _server(executor, McpSceneTools(scene_repository)),
        json_response=True,
        stateless=True,
        max_request_body_size=64 * 1024,
    )

    @asynccontextmanager
    async def lifespan(_: Starlette) -> AsyncIterator[None]:
        try:
            await repository.initialize()
            async with transport.run():
                yield
        finally:
            await repository.close()

    endpoint = McpEndpoint(
        transport,
        McpCredentials(repository.session_factory),
        TransportSecuritySettings(
            allowed_hosts=[
                "localhost",
                "localhost:*",
                "127.0.0.1",
                "127.0.0.1:*",
                "[::1]",
                "[::1]:*",
            ]
        ),
    )
    app = Starlette(routes=[Route("/mcp", endpoint)], lifespan=lifespan)
    app.router.redirect_slashes = False
    return app
