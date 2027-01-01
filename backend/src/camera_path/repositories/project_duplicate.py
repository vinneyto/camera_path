"""Copy only the saved scene graph, not operational/project history tables."""

from sqlalchemy import insert, select
from sqlalchemy.engine import RowMapping
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.models.common import new_id
from camera_path.persistence.comment_annotations import is_comment_annotation
from camera_path.persistence.enums import LibraryAssetStatus
from camera_path.persistence.records import (
    AimKeyframeRecord,
    AnchorRecord,
    AreaMeasurementRecord,
    CameraTrackRecord,
    DepthOfFieldKeyframeRecord,
    DistanceMeasurementRecord,
    LibraryAssetFileRecord,
    LibraryAssetRecord,
    LidarKeyframeRecord,
    MotionProfileRecord,
    OrientationKeyframeRecord,
    ProjectRecord,
    ProjectTimelineRecord,
    SceneObjectRecord,
    ScenePointRecord,
    SceneTextLabelRecord,
    SegmentAnchorRecord,
    SpeedKeyframeRecord,
    TrajectorySegmentRecord,
)
from camera_path.repositories.exceptions import ReferenceConflictError
from camera_path.repositories.project_duplicate_timeline import duplicate_curves, duplicate_timeline


async def _check_library_references(session: AsyncSession, source_id: str) -> None:
    # Projects and their saved placements are public. Only a ready, public
    # Library file may follow a reference into another public project. Check
    # the exact pair, and never write to Library or touch object storage.
    objects = SceneObjectRecord.__table__
    assets = LibraryAssetRecord.__table__
    files = LibraryAssetFileRecord.__table__
    refs = await session.execute(
        select(assets.c.status, assets.c.object_key, files.c.object_key)
        .select_from(
            objects.outerjoin(assets, objects.c.library_asset_id == assets.c.id).outerjoin(
                files,
                (objects.c.library_asset_id == files.c.asset_id)
                & (objects.c.library_asset_file_id == files.c.id),
            )
        )
        .where(objects.c.project_id == source_id, objects.c.library_asset_id.is_not(None))
        .distinct()
    )
    for status, asset_key, file_key in refs:
        if (
            status != LibraryAssetStatus.READY
            or not asset_key
            or not file_key
            or is_comment_annotation(asset_key)
            or is_comment_annotation(file_key)
        ):
            raise ReferenceConflictError(
                "The source references a missing or non-public Library file"
            )


async def copy_saved_project(
    session: AsyncSession, source: RowMapping, copy_id: str, name: str
) -> None:
    """The caller owns the write transaction and has checked the source revision."""
    await _check_library_references(session, source.id)

    async def read(model) -> list[dict]:
        table = model.__table__
        rows = await session.execute(select(table).where(table.c.project_id == source.id))
        return [dict(row) for row in rows.mappings()]

    def allocate(rows: list[dict]) -> dict[str, str]:
        return {row["id"]: new_id() for row in rows}

    async def write(model, rows: list[dict], ids: dict[str, str] | None = None):
        for row in rows:
            row["project_id"] = copy_id
            if ids is not None:
                row["id"] = ids[row["id"]]
        if rows:
            await session.execute(insert(model.__table__), rows)

    anchors = await read(AnchorRecord)
    points = await read(ScenePointRecord)
    segments = await read(TrajectorySegmentRecord)
    anchor_ids, point_ids, segment_ids = allocate(anchors), allocate(points), allocate(segments)
    curve_ids: dict[str, str] = {}
    curves = duplicate_curves(
        source.trajectory_objects,
        curve_ids,
        segment_ids,
        anchor_ids,
        source_id=source.id,
        copy_id=copy_id,
    )
    await session.execute(
        insert(ProjectRecord.__table__).values(
            id=copy_id,
            name=name,
            revision=0,
            bbox=source.bbox,
            viewport_appearance=source.viewport_appearance,
            cover_version=source.cover_version,
            cover_image=source.cover_image,
            trajectory_objects=curves,
            scene_object_sequence=source.scene_object_sequence,
        )
    )
    await write(AnchorRecord, anchors, anchor_ids)
    await write(ScenePointRecord, points, point_ids)
    await write(TrajectorySegmentRecord, segments, segment_ids)

    segment_anchor = SegmentAnchorRecord.__table__
    segment = TrajectorySegmentRecord.__table__
    links = await session.execute(
        select(segment_anchor)
        .join(segment, segment.c.id == segment_anchor.c.segment_id)
        .where(segment.c.project_id == source.id)
    )
    remapped_links = [
        {
            "segment_id": segment_ids[row.segment_id],
            "position": row.position,
            "anchor_id": anchor_ids[row.anchor_id],
        }
        for row in links
    ]
    if remapped_links:
        await session.execute(insert(segment_anchor), remapped_links)

    for model, point_column in (
        (CameraTrackRecord, "default_aim_scene_point_id"),
        (AimKeyframeRecord, "aim_scene_point_id"),
        (DepthOfFieldKeyframeRecord, "focus_scene_point_id"),
        (MotionProfileRecord, None),
        (SpeedKeyframeRecord, None),
        (OrientationKeyframeRecord, None),
        (LidarKeyframeRecord, None),
    ):
        rows = await read(model)
        if point_column is not None:
            for row in rows:
                if (old := row[point_column]) is not None:
                    row[point_column] = point_ids[old]
        await write(model, rows, allocate(rows) if "id" in model.__table__.c else None)

    placements = await read(SceneObjectRecord)
    placement_ids = allocate(placements)
    for row in placements:
        if (parent_id := row["parent_id"]) is not None:
            row["parent_id"] = placement_ids[parent_id]
        row["incarnation"] = new_id()
    await write(SceneObjectRecord, placements, placement_ids)

    target_ids = {"scene_object": placement_ids}
    for model, kind in (
        (SceneTextLabelRecord, "text_label"),
        (DistanceMeasurementRecord, "distance_measurement"),
        (AreaMeasurementRecord, "area_measurement"),
    ):
        rows = await read(model)
        target_ids[kind] = allocate(rows)
        await write(model, rows, target_ids[kind])

    if overlay := await session.get(ProjectTimelineRecord, source.id):
        await write(
            ProjectTimelineRecord,
            [{"data": duplicate_timeline(overlay.data, target_ids, point_ids, curve_ids)}],
        )
