from dataclasses import dataclass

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

    def values(self, undo: bool) -> tuple[Row | None, Row | None]:
        return (self.after, self.before) if undo else (self.before, self.after)


def read_scene_rows(session: Session, project_id: str) -> SceneRows:
    return {name: resource.rows(session, project_id) for name, resource in RESOURCES.items()}


def scene_operations(before: SceneRows, after: SceneRows) -> list[SceneRowOperation]:
    operations = []
    for name, resource in RESOURCES.items():
        old, new = before[name], after[name]
        for key in old.keys() | new.keys():
            left, right = old.get(key), new.get(key)
            if left == right or (resource.columns and (left is None or right is None)):
                continue
            if left is not None and right is not None:
                fields = [
                    field
                    for field in left
                    if left[field] != right[field]
                    or (name == SceneProposalRecord.__tablename__ and field == "revision")
                ]
                left = {field: left[field] for field in fields}
                right = {field: right[field] for field in fields}
            operations.append(SceneRowOperation(table=name, key=key, before=left, after=right))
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
