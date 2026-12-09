"""Command definitions shared by Camera Path agent callers."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from enum import StrEnum
from functools import partial
from types import MappingProxyType
from typing import Any

from fastapi import Request

from camera_path.agent.draft_tools import apply_draft_command, project_state
from camera_path.agent.scene_tools import SceneAgentTools
from camera_path.models import Project
from camera_path.services.job_pass_models import PassJobCreate


class CommandCaller(StrEnum):
    CHAT = "chat"
    MCP = "mcp"


CHAT_ONLY = frozenset({CommandCaller.CHAT})
CHAT_AND_MCP = frozenset({CommandCaller.CHAT, CommandCaller.MCP})


class CommandEffect(StrEnum):
    READ = "read"
    WRITE = "write"
    DESTRUCTIVE = "destructive"
    LIBRARY_WRITE = "library_write"
    JOB = "job"


@dataclass(frozen=True)
class ChatCommandContext:
    message_id: str
    request: Request | None
    allow_destructive: bool
    scene_tools: SceneAgentTools | None


SceneStateReader = Callable[[str], Awaitable[list[dict[str, Any]]]]
CommandHandler = Callable[
    [Project, dict[str, Any], SceneStateReader | None, ChatCommandContext | None],
    Awaitable[dict[str, Any]],
]


@dataclass(frozen=True)
class CommandDefinition:
    name: str
    description: str
    input_schema: dict[str, Any]
    handler: CommandHandler
    effect: CommandEffect
    callers: frozenset[CommandCaller]
    needs_scene: bool = False


async def _read_project(
    draft: Project,
    _arguments: dict[str, Any],
    read_scene: SceneStateReader | None,
    _chat: ChatCommandContext | None,
) -> dict[str, Any]:
    state = project_state(draft)
    if read_scene is not None:
        state["project_id"] = draft.id
        state["scene_objects"] = await read_scene(draft.id)
    return state


async def _run_draft(
    name: str,
    draft: Project,
    arguments: dict[str, Any],
    _read_scene: SceneStateReader | None,
    _chat: ChatCommandContext | None,
) -> dict[str, Any]:
    return apply_draft_command(draft, name, arguments)


async def _run_scene(
    name: str,
    draft: Project,
    arguments: dict[str, Any],
    _read_scene: SceneStateReader | None,
    chat: ChatCommandContext | None,
) -> dict[str, Any]:
    assert chat is not None and chat.scene_tools is not None
    return await chat.scene_tools.execute(
        draft,
        chat.message_id,
        name,
        arguments,
        chat.request,
        allow_destructive=chat.allow_destructive,
    )


def _draft_command(
    name: str,
    description: str,
    properties: dict[str, Any],
    *,
    effect: CommandEffect = CommandEffect.WRITE,
    callers: frozenset[CommandCaller] = CHAT_ONLY,
    handler: CommandHandler | None = None,
) -> CommandDefinition:
    return CommandDefinition(
        name,
        description,
        _object(properties),
        handler or partial(_run_draft, name),
        effect,
        callers,
    )


def _scene_command(
    name: str,
    description: str,
    properties: dict[str, Any],
    *,
    effect: CommandEffect = CommandEffect.WRITE,
    definitions: dict[str, Any] | None = None,
) -> CommandDefinition:
    schema = _object(properties)
    if definitions is not None:
        schema["$defs"] = definitions
    return CommandDefinition(
        name,
        description,
        schema,
        partial(_run_scene, name),
        effect,
        CHAT_ONLY,
        needs_scene=True,
    )


def _object(properties: dict[str, Any]) -> dict[str, Any]:
    return {
        "type": "object",
        "properties": properties,
        "required": list(properties),
        "additionalProperties": False,
    }


INTERPOLATION = {"type": "string", "enum": ["smoothstep", "linear", "hold"]}

ID = {"type": "string"}
OPTIONAL_ID = {"type": ["string", "null"]}
VECTOR = {"type": "array", "items": {"type": "number"}, "minItems": 3, "maxItems": 3}
QUATERNION = {**VECTOR, "minItems": 4, "maxItems": 4}


_DEFINITIONS = (
    _draft_command(
        "get_project_state",
        (
            "Read anchors, segments, scene points, speed, aim, orientation, "
            "depth-of-field keys and the static LiDAR presence key/settings."
        ),
        {},
        effect=CommandEffect.READ,
        callers=CHAT_AND_MCP,
        handler=_read_project,
    ),
    _draft_command(
        "set_default_speed",
        "Set the constant baseline speed in metres per second.",
        {"speed": {"type": "number", "exclusiveMinimum": 0}},
        callers=CHAT_AND_MCP,
    ),
    _draft_command(
        "create_spline",
        "Append a centripetal Catmull-Rom spline through path anchors.",
        {
            "anchor_ids": {"type": "array", "items": {"type": "string"}, "minItems": 2},
            "tension": {"type": "number", "minimum": 0, "maximum": 1},
        },
    ),
    _draft_command(
        "create_spiral",
        "Append a world-up-axis spiral which starts and ends at path anchors.",
        {
            "start_anchor_id": {"type": "string"},
            "center_anchor_id": {"type": "string"},
            "end_anchor_id": {"type": "string"},
            "turns": {"type": "number", "exclusiveMinimum": 0},
            "direction": {"type": "string", "enum": ["cw", "ccw"]},
            "radial_law": {"type": "string", "enum": ["linear", "smoothstep"]},
            "axial_law": {"type": "string", "enum": ["linear", "smoothstep"]},
        },
    ),
    _draft_command(
        "delete_segment",
        "Delete one path segment by id.",
        {"id": ID},
        effect=CommandEffect.DESTRUCTIVE,
    ),
    _draft_command(
        "create_scene_point",
        "Create a named world-space target which camera keys may look at.",
        {
            "label": {"type": "string", "minLength": 1},
            "position": {
                "type": "array",
                "items": {"type": "number"},
                "minItems": 3,
                "maxItems": 3,
            },
        },
    ),
    _draft_command(
        "update_scene_point",
        "Update the label and/or position of a scene point.",
        {
            "id": {"type": "string"},
            "label": {"type": ["string", "null"]},
            "position": {
                "type": ["array", "null"],
                "items": {"type": "number"},
                "minItems": 3,
                "maxItems": 3,
            },
        },
    ),
    _draft_command(
        "delete_scene_point",
        "Delete a scene point and optionally its camera keys.",
        {"id": {"type": "string"}, "cascade": {"type": "boolean"}},
        effect=CommandEffect.DESTRUCTIVE,
    ),
    _draft_command(
        "create_speed_keyframe",
        "Add a point to the speed-over-path graph.",
        {
            "path_position": {"type": "number", "minimum": 0, "maximum": 1},
            "speed": {"type": "number", "exclusiveMinimum": 0},
            "interpolation_to_next": INTERPOLATION,
        },
    ),
    _draft_command(
        "update_speed_keyframe",
        "Move or change one point on the speed graph.",
        {
            "id": {"type": "string"},
            "path_position": {"type": ["number", "null"], "minimum": 0, "maximum": 1},
            "speed": {"type": ["number", "null"], "exclusiveMinimum": 0},
            "interpolation_to_next": {
                "type": ["string", "null"],
                "enum": ["smoothstep", "linear", "hold", None],
            },
        },
    ),
    _draft_command(
        "delete_speed_keyframe",
        "Delete one point from the speed graph.",
        {"id": ID},
        effect=CommandEffect.DESTRUCTIVE,
    ),
    _draft_command(
        "create_camera_keyframe",
        "Add a follow-path or look-at point to the camera direction graph.",
        {
            "path_position": {"type": "number", "minimum": 0, "maximum": 1},
            "aim_kind": {"type": "string", "enum": ["follow_path", "look_at_point"]},
            "scene_point_id": {"type": ["string", "null"]},
            "direction": {
                "type": ["string", "null"],
                "enum": ["forward", "backward", None],
            },
            "interpolation_to_next": INTERPOLATION,
        },
    ),
    _draft_command(
        "update_camera_keyframe",
        "Move or change one point on the camera direction graph.",
        {
            "id": {"type": "string"},
            "path_position": {"type": ["number", "null"], "minimum": 0, "maximum": 1},
            "aim_kind": {
                "type": ["string", "null"],
                "enum": ["follow_path", "look_at_point", None],
            },
            "scene_point_id": {"type": ["string", "null"]},
            "direction": {
                "type": ["string", "null"],
                "enum": ["forward", "backward", None],
            },
            "interpolation_to_next": {
                "type": ["string", "null"],
                "enum": ["smoothstep", "linear", "hold", None],
            },
        },
    ),
    _draft_command(
        "delete_camera_keyframe",
        "Delete one point from the camera direction graph.",
        {"id": ID},
        effect=CommandEffect.DESTRUCTIVE,
    ),
    _draft_command(
        "create_camera_orientation_keyframe",
        "Add local yaw, pitch and roll offsets to the orientation track.",
        {
            "path_position": {"type": "number", "minimum": 0, "maximum": 1},
            "yaw_deg": {"type": "number"},
            "pitch_deg": {"type": "number"},
            "roll_deg": {"type": "number"},
            "interpolation_to_next": INTERPOLATION,
        },
    ),
    _draft_command(
        "update_camera_orientation_keyframe",
        "Move or change one local camera orientation keyframe.",
        {
            "id": {"type": "string"},
            "path_position": {"type": ["number", "null"], "minimum": 0, "maximum": 1},
            "yaw_deg": {"type": ["number", "null"]},
            "pitch_deg": {"type": ["number", "null"]},
            "roll_deg": {"type": ["number", "null"]},
            "interpolation_to_next": {
                "type": ["string", "null"],
                "enum": ["smoothstep", "linear", "hold", None],
            },
        },
    ),
    _draft_command(
        "delete_camera_orientation_keyframe",
        "Delete one local camera orientation keyframe.",
        {"id": ID},
        effect=CommandEffect.DESTRUCTIVE,
    ),
    _draft_command(
        "create_depth_of_field_keyframe",
        (
            "Enable depth of field or add a focus change. Use center_weighted_9 for "
            "nine-ray autofocus, or scene_point for a fixed scene target. A smaller "
            "focus_range_scale and a larger bokeh_scale produce a stronger effect."
        ),
        {
            "path_position": {"type": "number", "minimum": 0, "maximum": 1},
            "focus_kind": {
                "type": "string",
                "enum": ["center_weighted_9", "scene_point"],
            },
            "scene_point_id": {"type": ["string", "null"]},
            "focus_range_scale": {
                "type": "number",
                "exclusiveMinimum": 0,
                "description": "Sharp focus range relative to the scene radius; default 0.25.",
            },
            "bokeh_scale": {
                "type": "number",
                "minimum": 0,
                "description": "Artistic bokeh strength; default 6.",
            },
        },
    ),
    _draft_command(
        "update_depth_of_field_keyframe",
        "Move or change one depth-of-field focus key.",
        {
            "id": {"type": "string"},
            "path_position": {"type": ["number", "null"], "minimum": 0, "maximum": 1},
            "focus_kind": {
                "type": ["string", "null"],
                "enum": ["center_weighted_9", "scene_point", None],
            },
            "scene_point_id": {"type": ["string", "null"]},
            "focus_range_scale": {"type": ["number", "null"], "exclusiveMinimum": 0},
            "bokeh_scale": {"type": ["number", "null"], "minimum": 0},
        },
    ),
    _draft_command(
        "delete_depth_of_field_keyframe",
        "Delete one depth-of-field key. Deleting the last key disables the effect.",
        {"id": ID},
        effect=CommandEffect.DESTRUCTIVE,
    ),
    _draft_command(
        "set_lidar_timeline",
        (
            "Enable LiDAR or update its static angular sampling settings. There is "
            "exactly one presence key at position zero, with no animated settings. Null "
            "preserves the existing setting or uses its default when enabling."
        ),
        {
            "vertical_fov_deg": {
                "type": ["number", "null"],
                "exclusiveMinimum": 0,
                "exclusiveMaximum": 180,
                "description": "Symmetric vertical span in degrees; default 60 (-30..+30).",
            },
            "horizontal_resolution": {
                "type": ["integer", "null"],
                "minimum": 1,
                "maximum": 4096,
                "description": "Azimuth samples across 360 degrees; default 512.",
            },
            "vertical_resolution": {
                "type": ["integer", "null"],
                "minimum": 1,
                "maximum": 256,
                "description": "Elevation samples across the vertical span; default 32.",
            },
        },
    ),
    _draft_command(
        "delete_lidar_timeline",
        "Disable LiDAR by removing its sole presence key; preserve other tracks.",
        {},
        effect=CommandEffect.DESTRUCTIVE,
    ),
    _scene_command(
        "list_library_assets",
        "List ready library assets, names, bbox and placement defaults.",
        {},
        effect=CommandEffect.READ,
    ),
    _scene_command(
        "create_library_asset",
        (
            "Publish an attached original image in the library, idempotently. Use an "
            "attachment ID from the conversation."
        ),
        {"attachment_id": ID},
        effect=CommandEffect.LIBRARY_WRITE,
    ),
    _scene_command(
        "submit_job",
        (
            "Create an ordered pass job and link it to this chat message. Set "
            "start=false when the user requests approval before it runs."
        ),
        {
            "name": OPTIONAL_ID,
            "definition": {"$ref": "#/$defs/JobDefinition"},
            "start": {"type": "boolean"},
        },
        effect=CommandEffect.JOB,
        definitions=PassJobCreate.model_json_schema(by_alias=True)["$defs"],
    ),
    _scene_command(
        "start_chat_job",
        "Start an existing draft job linked to this project chat after user approval.",
        {"job_id": ID},
        effect=CommandEffect.JOB,
    ),
    _scene_command(
        "get_generation_job",
        "Read job status, generated assets and deferred scene placement outcome.",
        {"job_id": ID},
        effect=CommandEffect.READ,
    ),
    _scene_command(
        "fit_library_asset_to_anchor",
        (
            "Calculate world position, XYZW quaternion and uniform scale to fit a 3DGS "
            "bbox between an anchor base and upper pin, including library rotation "
            "defaults."
        ),
        {"anchor_id": ID, "library_asset_id": ID},
        effect=CommandEffect.READ,
    ),
    _scene_command(
        "replace_anchor_with_asset",
        (
            "Atomically fit/place a ready library 3DGS asset and remove an unused "
            "anchor. Anchors used by trajectory segments cannot be removed."
        ),
        {"anchor_id": ID, "library_asset_id": ID},
        effect=CommandEffect.DESTRUCTIVE,
    ),
    _scene_command(
        "create_scene_object",
        (
            "Place a library model with explicit local TRS. Quaternion order is XYZW. "
            "Use fit_library_asset_to_anchor for fitted transforms."
        ),
        {
            "library_asset_id": ID,
            "position": VECTOR,
            "quaternion": QUATERNION,
            "scale": VECTOR,
        },
    ),
    _scene_command(
        "create_scene_primitive",
        (
            "Place a client-rendered cube, sphere or cone. All have unit size, centered "
            "at the local origin: cube sides 1, sphere diameter 1, cone diameter/height "
            "1 (tip +Y). Use local TRS for dimensions and placement; quaternion order is "
            "XYZW. Color is an optional #RRGGBB string. Null parent_id places it at the "
            "scene root."
        ),
        {
            "type": {"type": "string", "enum": ["cube", "sphere", "cone"]},
            "color": {"type": ["string", "null"], "pattern": "^#[0-9a-fA-F]{6}$"},
            "parent_id": OPTIONAL_ID,
            "position": VECTOR,
            "quaternion": QUATERNION,
            "scale": VECTOR,
        },
    ),
    _scene_command(
        "update_scene_object",
        (
            "Move, rotate or scale an existing scene instance by its instance ID. Null "
            "preserves a field; quaternion order is XYZW."
        ),
        {
            "id": ID,
            "position": {**VECTOR, "type": ["array", "null"]},
            "quaternion": {**QUATERNION, "type": ["array", "null"]},
            "scale": {**VECTOR, "type": ["array", "null"]},
        },
    ),
    _scene_command(
        "delete_scene_object",
        (
            "Remove one scene instance, preserving its library asset. Children must be "
            "moved or removed first."
        ),
        {"id": ID},
        effect=CommandEffect.DESTRUCTIVE,
    ),
    _scene_command(
        "delete_anchor",
        "Remove one anchor unless a trajectory segment references it.",
        {"id": ID},
        effect=CommandEffect.DESTRUCTIVE,
    ),
)

COMMANDS = MappingProxyType({command.name: command for command in _DEFINITIONS})
