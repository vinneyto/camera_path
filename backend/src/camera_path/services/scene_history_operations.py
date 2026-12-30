import json
from dataclasses import dataclass
from hashlib import sha256

from pydantic import BaseModel, JsonValue
from sqlalchemy import Table, and_, select
from sqlalchemy.orm import Session

from camera_path.persistence import records
from camera_path.persistence.comment_scene_diff import SceneProposalRecord
from camera_path.repositories.exceptions import RevisionConflictError

Key = tuple[str | int, ...]
Row = dict[str, JsonValue]
SceneRows = dict[str, dict[Key, Row]]

_MISSING = object()


@dataclass(frozen=True)
class Resource:
    table: Table
    columns: tuple[str, ...] = ()
    order: str | None = None

    def rows(self, session: Session, project_id: str) -> dict[Key, Row]:
        primary = list(self.table.primary_key.columns)
        columns = (
            [*primary, *(self.table.c[name] for name in self.columns)]
            if self.columns
            else list(self.table.columns)
        )
        if self.table is records.ProjectRecord.__table__:
            scope = self.table.c.id == project_id
        elif self.table is records.SegmentAnchorRecord.__table__:
            segments = records.TrajectorySegmentRecord.__table__
            scope = self.table.c.segment_id.in_(
                select(segments.c.id).where(segments.c.project_id == project_id)
            )
        else:
            scope = self.table.c.project_id == project_id
        return {
            tuple(row[column.name] for column in primary): dict(row)
            for row in session.execute(select(*columns).where(scope)).mappings()
        }

    def identity(self, key: Key):
        return and_(
            *(
                column == value
                for column, value in zip(self.table.primary_key.columns, key, strict=True)
            )
        )


# Replay creates resources in dependency order and removes them in reverse.
RESOURCES = {
    table.name: Resource(table, columns, order)
    for table, columns, order in (
        (records.ProjectRecord.__table__, ("viewport_appearance",), None),
        (records.SceneObjectRecord.__table__, (), "sort_order"),
        (records.AnchorRecord.__table__, (), None),
        (records.ScenePointRecord.__table__, (), None),
        (records.DistanceMeasurementRecord.__table__, (), None),
        (records.AreaMeasurementRecord.__table__, (), None),
        (records.SceneTextLabelRecord.__table__, (), None),
        (records.TrajectorySegmentRecord.__table__, (), "position"),
        (records.SegmentAnchorRecord.__table__, (), None),
        (records.MotionProfileRecord.__table__, (), None),
        (records.SpeedKeyframeRecord.__table__, (), None),
        (records.CameraTrackRecord.__table__, (), None),
        (records.AimKeyframeRecord.__table__, (), None),
        (records.OrientationKeyframeRecord.__table__, (), None),
        (records.DepthOfFieldKeyframeRecord.__table__, (), None),
        (records.LidarKeyframeRecord.__table__, (), None),
        (records.ProjectTimelineRecord.__table__, (), None),
        # Object deletion clears this association. Comment content and membership
        # are outside scene history, including when a pin has since been deleted.
        (records.CommentPinRecord.__table__, ("scene_object_id",), None),
        (
            SceneProposalRecord.__table__,
            ("operations", "revision", "reviewed_scene_revision", "applied_scene_revision"),
            None,
        ),
    )
}


class SceneRowOperation(BaseModel):
    table: str
    key: Key
    before: Row | None
    after: Row | None
    order_sizes: tuple[int, int] | None = None
    placement_basis: str | None = None

    def values(self, undo: bool) -> tuple[Row | None, Row | None]:
        return (self.after, self.before) if undo else (self.before, self.after)


def read_scene_rows(session: Session, project_id: str) -> SceneRows:
    return {name: resource.rows(session, project_id) for name, resource in RESOURCES.items()}


def placement_basis(scene: SceneRows) -> str:
    rows = scene[records.SceneObjectRecord.__tablename__]
    content = json.dumps([rows[key] for key in sorted(rows)], sort_keys=True, separators=(",", ":"))
    return sha256(content.encode()).hexdigest()


def scene_operations(before: SceneRows, after: SceneRows) -> list[SceneRowOperation]:
    operations = []
    for name, resource in RESOURCES.items():
        old, new = before[name], after[name]
        for key in old.keys() | new.keys():
            left, right = old.get(key), new.get(key)
            if left == right or (resource.columns and (left is None or right is None)):
                continue
            order_sizes = None
            if resource.order is not None and (
                left is None or right is None or left[resource.order] != right[resource.order]
            ):
                order_sizes = (len(old), len(new))
            same_lifetime = name != records.SceneObjectRecord.__tablename__ or (
                left is not None
                and right is not None
                and left["incarnation"] == right["incarnation"]
            )
            if left is not None and right is not None and same_lifetime:
                fields = [
                    field
                    for field in left
                    if left[field] != right[field]
                    or (name == SceneProposalRecord.__tablename__ and field == "revision")
                    or (name == records.SceneObjectRecord.__tablename__ and field == "incarnation")
                ]
                left = {field: left[field] for field in fields}
                right = {field: right[field] for field in fields}
            payload = left.get("operations") if name == SceneProposalRecord.__tablename__ else None
            basis = (
                placement_basis(before)
                if isinstance(payload, dict) and "projection" in payload
                else None
            )
            operations.append(
                SceneRowOperation(
                    table=name,
                    key=key,
                    before=left,
                    after=right,
                    order_sizes=order_sizes,
                    placement_basis=basis,
                )
            )
    return operations


def update_value(current, expected, target):
    if current == expected:
        return target
    if isinstance(current, dict) and isinstance(expected, dict) and isinstance(target, dict):
        merged = dict(current)
        for key in expected.keys() | target.keys():
            before, after = expected.get(key, _MISSING), target.get(key, _MISSING)
            if before == after:
                continue
            change = update_value(current.get(key, _MISSING), before, after)
            if change is _MISSING:
                merged.pop(key, None)
            else:
                merged[key] = change
        return merged
    raise RevisionConflictError("A field in this history entry changed after the edit")
