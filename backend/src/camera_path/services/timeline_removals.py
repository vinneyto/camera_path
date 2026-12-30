"""Direction-sensitive track/key removal checks shared by timeline writes and replay."""

from camera_path.models import OBJECT_EFFECT_FIELDS, StoredProjectTimeline

CAMERA_TRACK_FIELDS = (
    "camera_progress",
    "aim",
    "orientation",
    "depth_of_field",
    "camera_position",
    "camera_orientation",
    "camera_fov",
)


def removes_keys(before, after) -> bool:
    retained = {key.id for key in after.keys} if after not in (None, "legacy") else set()
    return any(key.id not in retained for key in before.keys)


def removes_camera_track_content(name, before, after) -> bool:
    if before == "legacy":
        return name == "camera_progress" and after is None
    return before is not None and removes_keys(before, after)


def removes_visibility_content(before, after) -> bool:
    return any(id_ not in after or removes_keys(track, after[id_]) for id_, track in before.items())


def removes_effect_tracks(before, after, *, field: str) -> bool:
    return any(
        id_ not in after or (field == "explode_tracks" and removes_keys(track, after[id_]))
        for id_, track in before.items()
    )


def removes_timeline_content(before: StoredProjectTimeline, after: StoredProjectTimeline) -> bool:
    return (
        any(
            removes_camera_track_content(name, getattr(before, name), getattr(after, name))
            for name in CAMERA_TRACK_FIELDS
        )
        or removes_visibility_content(
            {track.target.key: track for track in before.visibility_tracks},
            {track.target.key: track for track in after.visibility_tracks},
        )
        or any(
            removes_effect_tracks(
                {track.target.key: track for track in getattr(before, name)},
                {track.target.key: track for track in getattr(after, name)},
                field=name,
            )
            for name in OBJECT_EFFECT_FIELDS
        )
    )
