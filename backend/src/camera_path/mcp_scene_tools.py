"""Explicit MCP scene-tool allowlist, independent of chat and REST discovery."""

from __future__ import annotations

import json
from functools import partial
from typing import Any

from jsonschema import validate
from mcp import types
from sqlalchemy import case, func, select, true

from camera_path.agent.command_executor import CommandAccess, CommandPermissionError
from camera_path.agent.command_registry import CommandCaller
from camera_path.mcp_credentials import McpCredentials
from camera_path.persistence.records import ProjectRecord, SceneObjectRecord
from camera_path.repositories.exceptions import ProjectNotFoundError
from camera_path.repositories.scene_object import SceneObjectRepository
from camera_path.services.revisions import require_project_revision
from camera_path.services.scene_objects import SceneObjectUpdate, persist_scene_object_update

# Never inherit newly added mutation fields (e.g. an asset replacement) implicitly.
EDIT_FIELDS = frozenset(
    {
        "name",
        "parent_id",
        "sort_order",
        "visible",
        "position",
        "quaternion",
        "scale",
        "local_matrix",
        "light",
    }
)
SCENE_TOOL_GRANTS = {
    "find_scene_objects": "scene_read",
    "update_scene_object": "scene_write",
}
PROJECT_ID = {"type": "string", "minLength": 1}
REVISION = {"type": "integer", "minimum": 0}


def _object(properties, required):
    return {
        "type": "object",
        "properties": properties,
        "required": required,
        "additionalProperties": False,
    }


def _update_schema() -> dict[str, Any]:
    model = SceneObjectUpdate.model_json_schema()
    changes = _object(
        {name: value for name, value in model["properties"].items() if name in EDIT_FIELDS}, []
    )
    changes["minProperties"] = 1
    schema = _object(
        {
            "project_id": PROJECT_ID,
            "id": PROJECT_ID,
            "expected_revision": REVISION,
            "changes": changes,
        },
        ["project_id", "id", "expected_revision", "changes"],
    )
    schema["$defs"] = model["$defs"]
    return schema


SCENE_TOOLS = {
    "find_scene_objects": types.Tool(
        name="find_scene_objects",
        description="Find compact object matches by literal name substring in this project. "
        "Returns all matches across pages, never chooses an ambiguous name.",
        inputSchema=_object(
            {
                "project_id": PROJECT_ID,
                "name": {"type": "string", "maxLength": 200, "default": ""},
                "limit": {"type": "integer", "minimum": 1, "maximum": 50, "default": 20},
                "cursor": _object(
                    {
                        "offset": {"type": "integer", "minimum": 0, "maximum": 2147483647},
                        "revision": REVISION,
                    },
                    ["offset", "revision"],
                ),
            },
            ["project_id"],
        ),
        annotations=types.ToolAnnotations(readOnlyHint=True, destructiveHint=False),
    ),
    "update_scene_object": types.Tool(
        name="update_scene_object",
        description="Update one saved scene object by ID and expected revision. "
        "Supports names, hierarchy, order, visibility, transforms and existing lights. "
        "Does not change Library references, remove objects, or access other projects.",
        inputSchema=_update_schema(),
        annotations=types.ToolAnnotations(readOnlyHint=False, destructiveHint=False),
    ),
}


class McpSceneTools:
    def __init__(self, repository: SceneObjectRepository):
        self.repository = repository

    @staticmethod
    def allowed(access: CommandAccess, name: str) -> bool:
        grant = SCENE_TOOL_GRANTS.get(name)
        return bool(access.caller is CommandCaller.MCP and grant and getattr(access, grant))

    async def execute(
        self, access: CommandAccess, name: str, args: dict[str, Any]
    ) -> dict[str, Any]:
        # Discovery and invocation both check grants; SDK cache is not an authorization boundary.
        if not self.allowed(access, name):
            raise CommandPermissionError("Scene tool permission required")
        if args.get("project_id") != access.project_id:
            raise CommandPermissionError("Command grant is for a different project")
        json.dumps(args, allow_nan=False)
        validate(args, SCENE_TOOLS[name].inputSchema)
        if name == "find_scene_objects":
            return await self.find(
                access.project_id,
                args.get("name", ""),
                args.get("limit", 20),
                args.get("cursor"),
            )
        if name == "update_scene_object":
            return await self.update(
                access,
                args["id"],
                args["expected_revision"],
                args["changes"],
            )
        raise CommandPermissionError("Unknown scene tool")

    async def find(
        self,
        project_id: str,
        name: str,
        limit: int,
        cursor: dict | None,
    ) -> dict[str, Any]:
        offset = cursor["offset"] if cursor else 0
        if type(offset) is not int or type(limit) is not int:
            raise ValueError("Page size and offset must be integers")
        obj = SceneObjectRecord
        kind = case(
            (obj.is_group, "group"),
            (obj.light.is_not(None), "light"),
            (obj.is_skybox, "skybox"),
            (obj.primitive.is_not(None), "primitive"),
            else_="asset",
        )
        matches = (
            select(obj.id, obj.name, obj.parent_id, obj.sort_order, kind.label("type"))
            .where(
                obj.project_id == project_id,
                func.lower(obj.name).contains(name.lower(), autoescape=True),
            )
            .order_by(obj.sort_order, obj.id)
            .offset(offset)
            .limit(limit + 1)
            .subquery()
        )
        # A single statement reads both the revision and a bounded page in one snapshot.
        async with self.repository.sessions() as session:
            rows = (
                await session.execute(
                    select(
                        ProjectRecord.revision,
                        matches.c.id,
                        matches.c.name,
                        matches.c.parent_id,
                        matches.c.type,
                    )
                    .select_from(ProjectRecord)
                    .outerjoin(matches, true())
                    .where(ProjectRecord.id == project_id)
                    .order_by(matches.c.sort_order, matches.c.id)
                )
            ).all()
        if not rows:
            raise ProjectNotFoundError(project_id)
        revision = rows[0].revision
        if cursor:
            require_project_revision(cursor["revision"], revision)
        objects = [
            {"id": row.id, "name": row.name, "parent_id": row.parent_id, "type": row.type}
            for row in rows[:limit]
            if row.id is not None
        ]
        return {
            "project_id": project_id,
            "revision": revision,
            "objects": objects,
            "next_cursor": {"offset": offset + limit, "revision": revision}
            if len(rows) > limit
            else None,
        }

    async def update(
        self,
        access: CommandAccess,
        object_id: str,
        expected: int,
        changes: dict[str, Any],
    ) -> dict[str, Any]:
        if type(expected) is not int:
            raise ValueError("Expected revision must be an integer")
        project_id = access.project_id
        data = SceneObjectUpdate.model_validate(changes)
        record, revision = await persist_scene_object_update(
            self.repository,
            project_id,
            object_id,
            data,
            expected,
            authorize_write=partial(
                McpCredentials.require_write_grant, access=access, grant="scene_write"
            ),
        )
        axes = {"position": "xyz", "quaternion": "xyzw", "scale": "xyz"}
        changed = {
            field: [getattr(record, f"{field}_{axis}") for axis in axes[field]]
            if field in axes
            else getattr(record, field)
            for field in data.model_fields_set
        }
        return {"project_id": project_id, "id": object_id, "revision": revision, "changes": changed}
