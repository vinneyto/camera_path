from camera_path.models import (
    CompiledProjectTimeline,
    CompiledSecondsDepthOfFieldKeyframe,
    CompiledSecondsDepthOfFieldTrack,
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
    return CompiledProjectTimeline(
        duration_seconds=timeline.duration_seconds,
        camera_progress=timeline.camera_progress,
        orientation=timeline.orientation,
        depth_of_field=compiled_focus,
    )
