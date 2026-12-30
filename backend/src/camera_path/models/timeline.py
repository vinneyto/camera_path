from __future__ import annotations

from typing import Annotated, Any, ClassVar, Literal, Self

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    model_validator,
    with_config,
)
from typing_extensions import TypedDict

from camera_path.models.camera_animation import (
    CameraFovTrack,
    CameraPositionTrack,
    CameraRotationTrack,
)
from camera_path.models.common import (
    Vec3,
)
from camera_path.models.timeline_tracks import (
    OBJECT_EFFECT_FIELDS,
    CameraProgressTrack,
    DropInTracks,
    ExplodeTracks,
    FadeInTracks,
    FadeOutTracks,
    IntervalObjectEffectTrack,
    ProjectDuration,
    SecondsAimKeyframe,
    SecondsAimTrack,
    SecondsDepthOfFieldKeyframe,
    SecondsDepthOfFieldTrack,
    SecondsOrientationTrack,
    VisibilityTargetKind,
    VisibilityTrack,
    VisibilityTracks,
)


class ProjectTimeline(BaseModel):
    """Authored seconds overlay. No row means the legacy virtual timeline."""

    duration_seconds: ProjectDuration
    camera_progress: CameraProgressTrack | Literal["legacy"] | None = "legacy"
    camera_position: CameraPositionTrack | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    camera_orientation: CameraRotationTrack | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    camera_fov: CameraFovTrack | None = Field(default=None, exclude_if=lambda value: value is None)
    aim: SecondsAimTrack | Literal["legacy"] = Field(
        default="legacy", exclude_if=lambda track: track == "legacy"
    )
    orientation: SecondsOrientationTrack | Literal["legacy"] = "legacy"
    depth_of_field: SecondsDepthOfFieldTrack | Literal["legacy"] = "legacy"
    visibility_tracks: VisibilityTracks = Field(
        default_factory=list,
        exclude_if=lambda tracks: not tracks,
        description="Visibility tracks for exact saved targets. Absent when there are none.",
    )

    explode_tracks: ExplodeTracks = Field(
        default_factory=list, exclude_if=lambda tracks: not tracks
    )
    drop_in_tracks: DropInTracks = Field(default_factory=list, exclude_if=lambda tracks: not tracks)
    fade_in_tracks: FadeInTracks = Field(default_factory=list, exclude_if=lambda tracks: not tracks)

    fade_out_tracks: FadeOutTracks = Field(
        default_factory=list, exclude_if=lambda tracks: not tracks
    )

    @model_validator(mode="after")
    def validate_key_ranges(self) -> Self:
        targets = {track.target.key for track in self.visibility_tracks}
        if len(targets) != len(self.visibility_tracks):
            raise ValueError("Visibility requires unique targets")
        for track in (
            self.camera_progress,
            self.camera_position,
            self.camera_orientation,
            self.camera_fov,
            self.aim,
            self.orientation,
            self.depth_of_field,
            *self.visibility_tracks,
            *self.explode_tracks,
        ):
            if track is None or track == "legacy":
                continue
            property_name = track.property if isinstance(track, VisibilityTrack) else track.kind
            ids: set[str] = set()
            previous = -1.0
            for key in track.keys:
                if key.id in ids or not previous < key.time_seconds <= self.duration_seconds:
                    raise ValueError(
                        f"{property_name} keys require unique IDs and strictly increasing "
                        "seconds within the project duration"
                    )
                previous = key.time_seconds
                ids.add(key.id)
        for field in OBJECT_EFFECT_FIELDS:
            tracks = getattr(self, field)
            if len({track.target.key for track in tracks}) != len(tracks):
                raise ValueError(f"{field} requires unique targets")
            for track in tracks:
                if isinstance(track, IntervalObjectEffectTrack) and not track.fits(
                    self.duration_seconds
                ):
                    raise ValueError(f"{field} requires an interval within the project duration")
        return self


class StoredProjectTimeline(ProjectTimeline):
    # Retain unknown future track fields on reads. Guard writes using model_extra.
    model_config = ConfigDict(extra="allow")

    # Kept in the overlay, not on the saved scene or on the public wire. A
    # proposal can later reuse a placement ID without reusing its timeline binding.
    retired_visibility_target_ids: list[str] = Field(
        default_factory=list, exclude_if=lambda ids: not ids
    )

    retired_effect_target_ids: dict[str, list[str]] = Field(
        default_factory=dict, exclude_if=lambda ids: not ids
    )

    # Older readers validate target kinds inside the original arrays. Keep
    # their compatible subset there and retain the full ordered list in an
    # extension field that older builds already fence against overwriting.
    _extended_storage_tracks: ClassVar[dict[str, str]] = {
        "visibility_tracks": "native_visibility_tracks",
        "fade_in_tracks": "native_fade_in_tracks",
    }

    @classmethod
    def from_storage(cls, data: dict[str, Any]) -> Self:
        decoded = data.copy()
        for field, extension in cls._extended_storage_tracks.items():
            if extension in decoded:
                decoded[field] = decoded.pop(extension)
        return cls.model_validate(decoded)

    def to_storage(self) -> dict[str, Any]:
        encoded = self.model_dump(mode="json")
        for field, extension in self._extended_storage_tracks.items():
            tracks = encoded.get(field, [])
            legacy = [
                track for track in tracks if track["target"]["kind"] in {"placement", "group"}
            ]
            if len(legacy) == len(tracks):
                continue
            encoded[extension] = tracks
            if legacy:
                encoded[field] = legacy
            else:
                encoded.pop(field)
        return encoded

    def stale_effect_targets(self, field: str, target_kinds: dict[str, str]) -> set[str]:
        stale = set(self.retired_effect_target_ids.get(field, []))
        for track in getattr(self, field):
            kind = target_kinds.get(track.target.key)
            if track.target.kind == "placement":
                supported = kind == "mesh" or (field == "drop_in_tracks" and kind == "placement")
            else:
                supported = kind == track.target.kind
            if not supported:
                stale.add(track.target.key)
        return stale

    def stale_visibility_targets(self, target_kinds: dict[str, VisibilityTargetKind]) -> set[str]:
        return set(self.retired_visibility_target_ids) | {
            track.target.key
            for track in self.visibility_tracks
            if target_kinds.get(track.target.key) != track.target.kind
        }


@with_config(ConfigDict(extra="forbid", json_schema_extra={"minProperties": 1}))
class ProjectTimelinePatch(TypedDict, total=False):
    duration_seconds: ProjectDuration
    explode_tracks: Annotated[
        ExplodeTracks,
        Field(description="Replace Explode tracks; omit to keep them or send [] to clear."),
    ]
    drop_in_tracks: Annotated[
        DropInTracks,
        ExplodeTracks,
        Field(description="Replace all drop-in tracks; omit to keep them or send [] to clear."),
    ]
    fade_in_tracks: Annotated[
        FadeInTracks,
        Field(description="Replace all fade-in tracks; omit to keep them or send [] to clear."),
    ]
    fade_out_tracks: Annotated[
        FadeOutTracks,
        Field(description="Replace all annotation fade-out tracks; omit to retain them."),
    ]
    camera_progress: CameraProgressTrack | Literal["legacy"] | None
    camera_position: CameraPositionTrack | None
    camera_orientation: CameraRotationTrack | None
    camera_fov: CameraFovTrack | None
    aim: SecondsAimTrack | Literal["legacy"]
    orientation: SecondsOrientationTrack | Literal["legacy"]
    depth_of_field: SecondsDepthOfFieldTrack | Literal["legacy"]
    visibility_tracks: Annotated[
        VisibilityTracks,
        Field(description="Replace all visibility tracks; omit to keep them, or send [] to clear."),
    ]


class CompiledSecondsDepthOfFieldKeyframe(SecondsDepthOfFieldKeyframe):
    focus_position: Vec3 | None = None


class CompiledSecondsDepthOfFieldTrack(SecondsDepthOfFieldTrack):
    keys: list[CompiledSecondsDepthOfFieldKeyframe] = Field(max_length=4096)


class CompiledSecondsAimKeyframe(SecondsAimKeyframe):
    target_position: Vec3 | None = None


class CompiledSecondsAimTrack(SecondsAimTrack):
    keys: list[CompiledSecondsAimKeyframe] = Field(min_length=1, max_length=4096)


class CompiledProjectTimeline(ProjectTimeline):
    aim: CompiledSecondsAimTrack | Literal["legacy"] = Field(
        default="legacy", exclude_if=lambda track: track == "legacy"
    )
    depth_of_field: CompiledSecondsDepthOfFieldTrack | Literal["legacy"] = "legacy"
    stale_explode_tracks: ExplodeTracks = Field(
        default_factory=list,
        exclude_if=lambda tracks: not tracks,
        json_schema_extra={"readOnly": True},
    )
    stale_drop_in_tracks: DropInTracks = Field(
        default_factory=list,
        exclude_if=lambda tracks: not tracks,
        json_schema_extra={"readOnly": True},
    )
    stale_fade_in_tracks: FadeInTracks = Field(
        default_factory=list,
        exclude_if=lambda tracks: not tracks,
        json_schema_extra={"readOnly": True},
    )
    stale_fade_out_tracks: FadeOutTracks = Field(
        default_factory=list,
        exclude_if=lambda tracks: not tracks,
        json_schema_extra={"readOnly": True},
    )
    stale_visibility_tracks: VisibilityTracks = Field(
        default_factory=list,
        exclude_if=lambda tracks: not tracks,
        description="Retained tracks for unavailable targets. Never use these for playback.",
        json_schema_extra={"readOnly": True},
    )


class ProjectTimelineCapability(BaseModel):
    version: Literal[1]
    visibility_tracks: Literal[True] = Field(description="Visibility authoring is supported.")
    native_visibility_tracks: Literal[True]
    annotation_fade_tracks: Literal[True]
    fade_in_tracks: Literal[True]
    drop_in_tracks: Literal[True]
    explode_tracks: Literal[True]
    seconds_camera_aim: Literal[True]
