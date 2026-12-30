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
PLACEMENTS = records.SceneObjectRecord.__tablename__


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
        (records.ProjectRecord.__table__, ("viewport_appearance", "trajectory_objects"), None),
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
    before_parent_incarnation: str | None = None
    after_parent_incarnation: str | None = None

    def values(self, undo: bool) -> tuple[Row | None, Row | None]:
        return (self.after, self.before) if undo else (self.before, self.after)


def read_scene_rows(session: Session, project_id: str) -> SceneRows:
    return {name: resource.rows(session, project_id) for name, resource in RESOURCES.items()}


def placement_basis(scene: SceneRows) -> str:
    rows = scene[PLACEMENTS]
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
            same_lifetime = name != PLACEMENTS or (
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
                    or (name == PLACEMENTS and field == "incarnation")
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
                    before_parent_incarnation=parent_incarnation(old, left)
                    if name == PLACEMENTS
                    else None,
                    after_parent_incarnation=parent_incarnation(new, right)
                    if name == PLACEMENTS
                    else None,
                )
            )
    return operations


def parent_incarnation(objects: dict[Key, Row], row: Row | None) -> str | None:
    parent_id = row.get("parent_id") if row is not None else None
    if not isinstance(parent_id, str):
        return None
    lifetime = objects.get((parent_id,), {}).get("incarnation")
    return lifetime if isinstance(lifetime, str) else None


def validate_replay_parents(
    operations: list[SceneRowOperation], source: SceneRows, target: SceneRows, *, undo: bool
) -> None:
    placements = [operation for operation in operations if operation.table == PLACEMENTS]
    for scene, before in ((source, not undo), (target, undo)):
        steps = {
            operation.key: (
                (operation.before, operation.before_parent_incarnation)
                if before
                else (operation.after, operation.after_parent_incarnation)
            )
            for operation in placements
        }
        for row, lifetime in steps.values():
            if row is None or (parent_id := row.get("parent_id")) is None:
                continue  # An edit that leaves the edge alone needs no parent evidence.
            if lifetime is None:
                # Legacy JSON can still prove a parent by a placement step on
                # this side of the same entry, never by the live public ID alone.
                parent_step, _ = steps.get((parent_id,), (None, None))
                lifetime = parent_step.get("incarnation") if parent_step is not None else None
            if not lifetime or lifetime != parent_incarnation(scene[PLACEMENTS], row):
                raise RevisionConflictError("The original parent placement is no longer proven")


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
