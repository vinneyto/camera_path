"""Remap references inside saved trajectory and timeline JSON without reauthoring values."""

from copy import deepcopy

from camera_path.models.common import new_id
from camera_path.models.timeline import StoredProjectTimeline
from camera_path.models.timeline_tracks import OBJECT_EFFECT_FIELDS, timeline_target_key
from camera_path.models.trajectory_object import legacy_trajectory_v1_id
from camera_path.repositories.exceptions import ReferenceConflictError


def remapped(ids: dict[str, str], old: str) -> str:
    # A retired track can refer to an already-deleted object. Supply a fresh
    # unresolved identity instead of pointing back into the source project.
    if old not in ids:
        ids[old] = new_id()
    return ids[old]


def duplicate_curves(
    curves: list[dict] | None,
    curve_ids: dict[str, str],
    segment_ids: dict[str, str],
    anchor_ids: dict[str, str],
    *,
    source_id: str,
    copy_id: str,
) -> list[dict] | None:
    curves = deepcopy(curves)
    for curve in curves or []:
        old_id = curve["id"]
        provenance = curve.get("legacy_source")
        if provenance is not None:
            if provenance.get("migration") != 1:
                raise ReferenceConflictError("Cannot duplicate unknown trajectory provenance")
            # Only the actual migrated curve claims the copy's stable slot.
            # The migration then skips it, even after the legacy route is edited.
            if old_id == legacy_trajectory_v1_id(source_id):
                curve_ids[old_id] = legacy_trajectory_v1_id(copy_id)
        curve["id"] = remapped(curve_ids, old_id)

        # Preserve archival geometry, remapping even IDs of deleted rows.
        if provenance is None:
            continue
        provenance["anchors"] = {
            remapped(anchor_ids, key): {**anchor, "id": remapped(anchor_ids, anchor["id"])}
            for key, anchor in provenance["anchors"].items()
        }
        for segment in provenance["segments"]:
            segment["id"] = remapped(segment_ids, segment["id"])
            if segment["kind"] == "spline":
                segment["anchor_ids"] = [remapped(anchor_ids, key) for key in segment["anchor_ids"]]
            else:
                for field in ("start_anchor_id", "center_anchor_id", "end_anchor_id"):
                    segment[field] = remapped(anchor_ids, segment[field])
    return curves


def duplicate_timeline(
    source: dict,
    target_ids: dict[str, dict[str, str]],
    point_ids: dict[str, str],
    curve_ids: dict[str, str],
) -> dict:
    if StoredProjectTimeline.from_storage(source).model_extra:
        raise ReferenceConflictError(
            "Cannot duplicate a timeline authored by a newer Camera Path API"
        )
    result = deepcopy(source)
    for field in (
        "camera_progress",
        "camera_position",
        "camera_orientation",
        "camera_fov",
        "aim",
        "orientation",
        "depth_of_field",
    ):
        track = result.get(field)
        if not isinstance(track, dict):
            continue
        for key in track["keys"]:
            key["id"] = new_id()
            if field in {"camera_position", "camera_orientation"}:
                value = key["value"]
                if value["kind"] == "trajectory":
                    value["trajectory_id"] = remapped(curve_ids, value["trajectory_id"])
            elif field in {"aim", "depth_of_field"}:
                value = key["focus" if field == "depth_of_field" else "aim"]
                if "scene_point_id" in value:
                    value["scene_point_id"] = remapped(point_ids, value["scene_point_id"])

    def remap_tracks(field: str, retired: list[str]) -> list[str]:
        target_keys: dict[str, str] = {}
        key_ids: dict[str, dict[str, str]] = {}
        # Native-capable storage may contain both the full and legacy-subset
        # arrays; their corresponding tracks must keep the same remapped IDs.
        extension = StoredProjectTimeline._extended_storage_tracks.get(field)
        for storage_field in (field, extension):
            for track in result.get(storage_field, []):
                target = track["target"]
                kind, old_id = target["kind"], target["id"]
                key = timeline_target_key(kind, old_id)
                target["id"] = remapped(target_ids.get(kind, target_ids["scene_object"]), old_id)
                target_keys[key] = timeline_target_key(kind, target["id"])
                ids = key_ids.setdefault(key, {})
                for frame in track.get("keys", []):
                    frame["id"] = remapped(ids, frame["id"])
        # Retirement is relevant only alongside an authored track, including
        # tracks whose old placement ID was later reused by another object.
        return sorted(target_keys[key] for key in retired if key in target_keys)

    # Preserve missing fields and the storage format of the source overlay.
    visibility_retired = remap_tracks(
        "visibility_tracks", result.get("retired_visibility_target_ids", [])
    )
    if "retired_visibility_target_ids" in result:
        result["retired_visibility_target_ids"] = visibility_retired
    retired_effects = result.get("retired_effect_target_ids", {})
    for field in OBJECT_EFFECT_FIELDS:
        retired = remap_tracks(field, retired_effects.get(field, []))
        if field in retired_effects:
            retired_effects[field] = retired
    return result
