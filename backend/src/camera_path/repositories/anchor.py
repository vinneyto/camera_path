from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.models import Anchor, AnchorCreate
from camera_path.persistence.enums import LiftAxis
from camera_path.persistence.marker_conversions import ArchivedCommentThreadRecord
from camera_path.persistence.records import AnchorRecord, Vector3
from camera_path.repositories.exceptions import ReferenceConflictError
from camera_path.repositories.sync import sync_rows


def to_anchor(record: AnchorRecord) -> Anchor:
    return Anchor(
        id=record.id,
        label=record.label,
        surface_position=record.surface_position.as_tuple(),
        surface_normal=record.surface_normal.as_tuple(),
        lift=record.lift,
        lift_axis=record.lift_axis.value,
    )


class AnchorRepository:
    def __init__(self, session: AsyncSession) -> None:
        self.session = session

    async def list(self, project_id: str) -> dict[str, Anchor]:
        records = await self.session.scalars(
            select(AnchorRecord).where(AnchorRecord.project_id == project_id)
        )
        return {record.id: to_anchor(record) for record in records}

    async def add(self, project_id: str, data: AnchorCreate) -> None:
        anchor = Anchor(**data.model_dump())
        self.session.add(AnchorRecord(**anchor_values(project_id, anchor)))
        await self.session.flush()

    async def replace(self, project_id: str, anchors: dict[str, Anchor]) -> None:
        archived = await self.session.scalars(
            select(AnchorRecord)
            .join(
                ArchivedCommentThreadRecord,
                ArchivedCommentThreadRecord.anchor_id == AnchorRecord.id,
            )
            .where(AnchorRecord.project_id == project_id)
        )
        for record in archived:
            anchor = anchors.get(record.id)
            if anchor is None:
                raise ReferenceConflictError(
                    "Restore the archived comment before deleting its anchor."
                )
            if anchor.surface_position != record.surface_position.as_tuple():
                raise ReferenceConflictError(
                    "An anchor holding a thread must keep its original comment base."
                )
        await sync_rows(
            self.session,
            AnchorRecord,
            project_id,
            [anchor_values(project_id, item) for item in anchors.values()],
        )


def anchor_values(project_id: str, anchor: Anchor) -> dict:
    return dict(
        id=anchor.id,
        project_id=project_id,
        label=anchor.label,
        surface_position=Vector3(*anchor.surface_position),
        surface_normal=Vector3(*anchor.surface_normal),
        lift=anchor.lift,
        lift_axis=LiftAxis(anchor.lift_axis),
    )
