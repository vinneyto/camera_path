from camera_path.models import (
    OBJECT_EFFECT_FIELDS,
    CompiledProjectTimeline,
    CompiledSecondsAimKeyframe,
    CompiledSecondsAimTrack,
    CompiledSecondsDepthOfFieldKeyframe,
    CompiledSecondsDepthOfFieldTrack,
    LookAtPointAim,
    Project,
    ScenePointDepthOfFieldFocus,
)


def compile_timeline(project: Project) -> CompiledProjectTimeline | None:
    timeline = project.timeline
    if timeline is None:
        return None
    focus_track = timeline.depth_of_field
    compiled_focus: CompiledSecondsDepthOfFieldTrack | str = "legacy"
    if focus_track != "legacy":
        keys = []
        for key in focus_track.keys:
            point = (
                project.scene_points.get(key.focus.scene_point_id)
                if isinstance(key.focus, ScenePointDepthOfFieldFocus)
                else None
            )
            keys.append(
                CompiledSecondsDepthOfFieldKeyframe(
                    **key.model_dump(), focus_position=point.position if point else None
                )
            )
        compiled_focus = CompiledSecondsDepthOfFieldTrack(kind="depth_of_field", keys=keys)
    compiled_aim = "legacy"
    if timeline.aim != "legacy":
        aim_keys = []
        for key in timeline.aim.keys:
            point = (
                project.scene_points.get(key.aim.scene_point_id)
                if isinstance(key.aim, LookAtPointAim)
                else None
            )
            aim_keys.append(
                CompiledSecondsAimKeyframe(
                    **key.model_dump(), target_position=point.position if point else None
                )
            )
        compiled_aim = CompiledSecondsAimTrack(kind="camera_aim", keys=aim_keys)
    stale_targets = timeline.stale_visibility_targets(project.visibility_target_kinds)
    effects = {}
    for field in OBJECT_EFFECT_FIELDS:
        stale = timeline.stale_effect_targets(field, project.effect_target_kinds)
        tracks = getattr(timeline, field)
        effects[field] = [track for track in tracks if track.target.key not in stale]
        effects[f"stale_{field}"] = [track for track in tracks if track.target.key in stale]
    return CompiledProjectTimeline(
        **effects,
        duration_seconds=timeline.duration_seconds,
        camera_progress=timeline.camera_progress,
        camera_position=timeline.camera_position,
        camera_orientation=timeline.camera_orientation,
        camera_fov=timeline.camera_fov,
        aim=compiled_aim,
        orientation=timeline.orientation,
        depth_of_field=compiled_focus,
        visibility_tracks=[
            track for track in timeline.visibility_tracks if track.target.key not in stale_targets
        ],
        stale_visibility_tracks=[
            track for track in timeline.visibility_tracks if track.target.key in stale_targets
        ],
    )
