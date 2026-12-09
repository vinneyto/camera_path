"""Edits to an in-memory project draft."""

from typing import Any

from camera_path.models import (
    CameraKeyframe,
    CameraOrientation,
    CameraOrientationKeyframe,
    CenterWeightedDepthOfFieldFocus,
    DepthOfFieldKeyframe,
    FollowPathAim,
    LidarKeyframe,
    LidarSettings,
    LookAtPointAim,
    MotionProfileUpdate,
    Project,
    ScenePoint,
    ScenePointDepthOfFieldFocus,
    SpeedKeyframe,
    SpiralSegment,
    SplineSegment,
)
from camera_path.services.timelines import TimelineService
from camera_path.trajectory import validate_project


def project_state(draft: Project) -> dict[str, Any]:
    return {
        "anchors": [item.model_dump() for item in draft.anchors.values()],
        "segments": [item.model_dump() for item in draft.segments],
        "scene_points": [item.model_dump() for item in draft.scene_points.values()],
        "motion_profile": draft.motion_profile.model_dump(),
        "camera_track": draft.camera_track.model_dump(),
    }


def _aim(arguments: dict[str, Any]) -> FollowPathAim | LookAtPointAim:
    if arguments["aim_kind"] == "look_at_point":
        if not arguments.get("scene_point_id"):
            raise ValueError("scene_point_id is required for look_at_point")
        return LookAtPointAim(scene_point_id=arguments["scene_point_id"])
    return FollowPathAim(direction=arguments.get("direction") or "forward")


def _depth_of_field_focus(
    arguments: dict[str, Any],
) -> CenterWeightedDepthOfFieldFocus | ScenePointDepthOfFieldFocus:
    if arguments["focus_kind"] == "scene_point":
        if not arguments.get("scene_point_id"):
            raise ValueError("scene_point_id is required for scene_point focus")
        return ScenePointDepthOfFieldFocus(scene_point_id=arguments["scene_point_id"])
    return CenterWeightedDepthOfFieldFocus()


def apply_draft_command(draft: Project, name: str, arguments: dict[str, Any]) -> Any:
    if name == "set_default_speed":
        TimelineService.apply_motion_profile(
            draft, MotionProfileUpdate(default_speed=arguments["speed"])
        )
        item = draft.motion_profile
    elif name == "create_spline":
        item = SplineSegment(**arguments)
        draft.segments.append(item)
    elif name == "create_spiral":
        item = SpiralSegment(**arguments)
        draft.segments.append(item)
    elif name == "delete_segment":
        item = _delete_list_item(draft.segments, arguments["id"], "segment")
    elif name == "create_scene_point":
        item = ScenePoint(**arguments)
        draft.scene_points[item.id] = item
    elif name == "update_scene_point":
        item = _update_dict_item(draft.scene_points, arguments, "scene point")
    elif name == "delete_scene_point":
        item = _delete_scene_point(draft, arguments["id"], arguments["cascade"])
    elif name == "create_speed_keyframe":
        item = SpeedKeyframe(**arguments)
        draft.motion_profile.keyframes[item.id] = item
    elif name == "update_speed_keyframe":
        item = _update_dict_item(draft.motion_profile.keyframes, arguments, "speed keyframe")
    elif name == "delete_speed_keyframe":
        item = _delete_dict_item(draft.motion_profile.keyframes, arguments["id"], "speed keyframe")
    elif name == "create_camera_keyframe":
        aim = _aim(arguments)
        item = CameraKeyframe(
            path_position=arguments["path_position"],
            aim=aim,
            interpolation_to_next=arguments["interpolation_to_next"],
        )
        draft.camera_track.keyframes[item.id] = item
    elif name == "update_camera_keyframe":
        patch = {
            key: value
            for key, value in arguments.items()
            if key in {"path_position", "interpolation_to_next"} and value is not None
        }
        if arguments["aim_kind"] is not None:
            patch["aim"] = _aim(arguments)
        item = _update_dict_item(
            draft.camera_track.keyframes,
            {"id": arguments["id"], **patch},
            "camera keyframe",
        )
    elif name == "delete_camera_keyframe":
        item = _delete_dict_item(draft.camera_track.keyframes, arguments["id"], "camera keyframe")
    elif name == "create_camera_orientation_keyframe":
        item = CameraOrientationKeyframe(
            path_position=arguments["path_position"],
            orientation=CameraOrientation(
                yaw_deg=arguments["yaw_deg"],
                pitch_deg=arguments["pitch_deg"],
                roll_deg=arguments["roll_deg"],
            ),
            interpolation_to_next=arguments["interpolation_to_next"],
        )
        draft.camera_track.orientation_keyframes[item.id] = item
    elif name == "update_camera_orientation_keyframe":
        item_id = arguments["id"]
        if item_id not in draft.camera_track.orientation_keyframes:
            raise KeyError(f"camera orientation keyframe {item_id} not found")
        old = draft.camera_track.orientation_keyframes[item_id]
        orientation_patch = {
            key: value
            for key, value in arguments.items()
            if key in {"yaw_deg", "pitch_deg", "roll_deg"} and value is not None
        }
        patch = {
            key: value
            for key, value in arguments.items()
            if key in {"path_position", "interpolation_to_next"} and value is not None
        }
        if orientation_patch:
            patch["orientation"] = CameraOrientation.model_validate(
                {**old.orientation.model_dump(), **orientation_patch}
            )
        item = _update_dict_item(
            draft.camera_track.orientation_keyframes,
            {"id": item_id, **patch},
            "camera orientation keyframe",
        )
    elif name == "delete_camera_orientation_keyframe":
        item = _delete_dict_item(
            draft.camera_track.orientation_keyframes,
            arguments["id"],
            "camera orientation keyframe",
        )
    elif name == "create_depth_of_field_keyframe":
        item = DepthOfFieldKeyframe(
            path_position=arguments["path_position"],
            focus=_depth_of_field_focus(arguments),
            focus_range_scale=arguments["focus_range_scale"],
            bokeh_scale=arguments["bokeh_scale"],
        )
        draft.camera_track.depth_of_field_keyframes[item.id] = item
    elif name == "update_depth_of_field_keyframe":
        patch = {
            key: value
            for key, value in arguments.items()
            if key in {"path_position", "focus_range_scale", "bokeh_scale"} and value is not None
        }
        if arguments["focus_kind"] is not None:
            patch["focus"] = _depth_of_field_focus(arguments)
        item = _update_dict_item(
            draft.camera_track.depth_of_field_keyframes,
            {"id": arguments["id"], **patch},
            "depth of field keyframe",
        )
    elif name == "delete_depth_of_field_keyframe":
        item = _delete_dict_item(
            draft.camera_track.depth_of_field_keyframes,
            arguments["id"],
            "depth of field keyframe",
        )
    elif name == "set_lidar_timeline":
        settings = LidarSettings.model_validate(
            {key: value for key, value in arguments.items() if value is not None}
        )
        old = draft.camera_track.lidar_keyframe
        item = LidarKeyframe.model_validate(
            {
                **(old.model_dump() if old is not None else {}),
                **settings.model_dump(exclude_unset=True),
            }
        )
        draft.camera_track.lidar_keyframe = item
    elif name == "delete_lidar_timeline":
        item = draft.camera_track.lidar_keyframe
        draft.camera_track.lidar_keyframe = None
    else:
        raise ValueError(f"unknown tool: {name}")
    validate_project(draft)
    return {"id": getattr(item, "id", None), "status": "ok"}


def _update_dict_item(items: dict[str, Any], arguments: dict[str, Any], label: str) -> Any:
    item_id = arguments["id"]
    if item_id not in items:
        raise KeyError(f"{label} {item_id} not found")
    patch = {key: value for key, value in arguments.items() if key != "id" and value is not None}
    old = items[item_id]
    items[item_id] = old.__class__.model_validate({**old.model_dump(), **patch})
    return items[item_id]


def _delete_dict_item(items: dict[str, Any], item_id: str, label: str) -> Any:
    if item_id not in items:
        raise KeyError(f"{label} {item_id} not found")
    return items.pop(item_id)


def _delete_list_item(items: list[Any], item_id: str, label: str) -> Any:
    for index, item in enumerate(items):
        if item.id == item_id:
            return items.pop(index)
    raise KeyError(f"{label} {item_id} not found")


def _delete_scene_point(draft: Project, item_id: str, cascade: bool) -> Any:
    if item_id not in draft.scene_points:
        raise KeyError(f"scene point {item_id} not found")
    if (
        isinstance(draft.camera_track.default_aim, LookAtPointAim)
        and draft.camera_track.default_aim.scene_point_id == item_id
    ):
        raise ValueError(f"scene point {item_id} is used by the default camera aim")
    references = [
        item.id
        for item in draft.camera_track.keyframes.values()
        if isinstance(item.aim, LookAtPointAim) and item.aim.scene_point_id == item_id
    ]
    depth_of_field_references = [
        item.id
        for item in draft.camera_track.depth_of_field_keyframes.values()
        if isinstance(item.focus, ScenePointDepthOfFieldFocus)
        and item.focus.scene_point_id == item_id
    ]
    all_references = references + depth_of_field_references
    if all_references and not cascade:
        raise ValueError(
            f"scene point {item_id} is used by camera or depth of field keyframes {all_references}"
        )
    for keyframe_id in references:
        del draft.camera_track.keyframes[keyframe_id]
    for keyframe_id in depth_of_field_references:
        del draft.camera_track.depth_of_field_keyframes[keyframe_id]
    return draft.scene_points.pop(item_id)
