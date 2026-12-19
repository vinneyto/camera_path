"""Reversible marker conversions serialized with project writes."""

import hashlib
from math import isfinite
from typing import Annotated, Any, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, FiniteFloat
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.models import Anchor
from camera_path.persistence.comment_threads import CommentMessageRecord, comment_document
from camera_path.persistence.enums import CommentThreadStatus, LiftAxis
from camera_path.persistence.marker_conversions import (
    ArchivedCommentThreadRecord,
    MarkerConversionRecord,
)
from camera_path.persistence.records import (
    AnchorRecord,
    CommentPinRecord,
    SegmentAnchorRecord,
    Vector3,
)
from camera_path.repositories import ProjectNotFoundError, ProjectRepository
from camera_path.repositories.anchor import to_anchor
from camera_path.repositories.exceptions import ReferenceConflictError
from camera_path.services.api_keys import ApprovedLocalAgent
from camera_path.services.comment_pins import (
    CommentPin,
    comment_time,
    initial_message,
    scoped_pin,
    to_pin,
)
from camera_path.services.comment_threads import CommentThreadMessage
from camera_path.services.revisions import (
    advance_project_revision,
    lock_project_revision,
    require_project_revision,
)


class MarkerConversionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    client_conversion_id: UUID
    marker_id: str = Field(min_length=1, max_length=128)


class RaiseCommentMarker(MarkerConversionRequest):
    destination: Literal["anchor"]
    lift: Annotated[FiniteFloat, Field(gt=0)]


class CollapseAnchorMarker(MarkerConversionRequest):
    destination: Literal["comment"]


MarkerConversion = Annotated[
    RaiseCommentMarker | CollapseAnchorMarker, Field(discriminator="destination")
]


class MarkerConversionReceipt(BaseModel):
    marker_id: str
    destination: Literal["anchor", "comment"]
    applied_revision: int
    marker: Anchor | CommentPin | None = Field(
        description="Destination marker at the applied revision; null on a historical replay."
    )


class ArchivedThread(BaseModel):
    base: tuple[FiniteFloat, FiniteFloat, FiniteFloat]
    status: CommentThreadStatus
    messages: list[dict[str, Any]] = Field(min_length=1)


class MarkerConversions:
    def __init__(self, repository: ProjectRepository):
        self.sessions = repository.session_factory

    async def convert(
        self, project_id: str, expected: int, data: MarkerConversion,
        *, actor: str | ApprovedLocalAgent,
    ) -> tuple[MarkerConversionReceipt, int]:
        client_id = str(data.client_conversion_id)
        digest = hashlib.sha256(data.model_dump_json().encode()).hexdigest()
        async with self.sessions.begin() as session:
            # Hold the writer lock across receipt lookup, reference checks and the swap.
            current = await lock_project_revision(session, project_id)
            if current is None:
                raise ProjectNotFoundError(project_id)
            receipt = await session.get(MarkerConversionRecord, (project_id, client_id))
            if receipt is not None:
                if receipt.payload_hash != digest:
                    raise ReferenceConflictError(
                        "Conversion ID already used for a different request"
                    )
                if expected != receipt.expected_revision:
                    require_project_revision(expected, current)
                applied = receipt.expected_revision + 1
            else:
                applied = await advance_project_revision(session, project_id, expected)
                if isinstance(data, RaiseCommentMarker):
                    await self._raise_comment(session, project_id, data.marker_id, data.lift)
                else:
                    await self._collapse_anchor(
                        session, project_id, data.marker_id, actor=actor
                    )
                session.add(
                    MarkerConversionRecord(
                        project_id=project_id,
                        client_conversion_id=client_id,
                        payload_hash=digest,
                        expected_revision=expected,
                    )
                )
                current = applied
            marker: Anchor | CommentPin | None = None
            if current == applied:
                if data.destination == "anchor":
                    anchor = await session.get(AnchorRecord, data.marker_id)
                    assert anchor is not None and anchor.project_id == project_id
                    marker = to_anchor(anchor)
                else:
                    pin = await scoped_pin(session, project_id, data.marker_id)
                    marker = to_pin(pin, await initial_message(session, pin))
        return MarkerConversionReceipt(
            marker_id=data.marker_id,
            destination=data.destination,
            applied_revision=applied,
            marker=marker,
        ), current

    async def _raise_comment(
        self, session: AsyncSession, project_id: str, marker_id: str, lift: float
    ) -> None:
        pin = await scoped_pin(session, project_id, marker_id)
        if await session.get(AnchorRecord, marker_id) is not None:
            raise ReferenceConflictError("An anchor already has this marker ID")
        if not isfinite(pin.position.y + lift):
            raise ReferenceConflictError("Anchor height is outside the scene's numeric range")
        first_id = await session.scalar(
            select(CommentMessageRecord.id)
            .where(CommentMessageRecord.pin_id == marker_id)
            .order_by(CommentMessageRecord.sequence)
            .limit(1)
        )
        if first_id != marker_id:
            raise ReferenceConflictError("The complete comment history could not be preserved")
        anchor = AnchorRecord(
            id=marker_id,
            project_id=project_id,
            label=f"Anchor {marker_id[:8]}",
            surface_position=pin.position,
            surface_normal=Vector3(0, 1, 0),
            lift=lift,
            lift_axis=LiftAxis.WORLD_UP,
        )
        association = pin.scene_object_id
        session.add(anchor)
        await session.flush()
        session.add(
            ArchivedCommentThreadRecord(
                anchor_id=marker_id,
                scene_object_id=association,
                # Only pre-0061 archives need snapshots. Suspended relational rows are canonical.
                snapshot={},
            )
        )
        # Keep the original rows and their exact foreign-key scoped outbox and binding.
        # The archive continues to own the inactive thread, including on true deletion.
        await session.flush()
        pin.suspended_by_anchor_id = marker_id
        pin.marker_epoch += 1

    async def _collapse_anchor(
        self, session: AsyncSession, project_id: str, marker_id: str,
        *, actor: str | ApprovedLocalAgent,
    ) -> None:
        anchor = await session.get(AnchorRecord, marker_id)
        if anchor is None or anchor.project_id != project_id:
            raise KeyError(marker_id)
        if (
            await session.scalar(
                select(SegmentAnchorRecord.anchor_id)
                .where(SegmentAnchorRecord.anchor_id == marker_id)
                .limit(1)
            )
            is not None
        ):
            raise ReferenceConflictError(
                "This anchor is used by a trajectory. Remove its trajectory references first."
            )
        # Never recover a base from the glyph location, including legacy normal lifts.
        base = anchor.surface_position.as_tuple()
        archive = await session.get(ArchivedCommentThreadRecord, marker_id)
        suspended = await session.get(CommentPinRecord, marker_id)
        if suspended is not None and (
            archive is None
            or suspended.suspended_by_anchor_id != marker_id
            or suspended.project_id != project_id
        ):
            raise ReferenceConflictError("A comment already has this marker ID")
        if suspended is not None:
            if suspended.position.as_tuple() != base:
                raise ReferenceConflictError(
                    "The anchor moved from the original comment base. "
                    "Restore its base before collapsing it."
                )
            # Unlink before deleting the archive; this is a restore, not its deletion cascade.
            suspended.suspended_by_anchor_id = None
            suspended.marker_epoch += 1
            await session.flush()
            await session.delete(anchor)
            await session.flush()
            return
        association = archive.scene_object_id if archive else None
        status = CommentThreadStatus.NOT_IN_PROGRESS
        if archive:
            try:
                thread = ArchivedThread.model_validate(archive.snapshot)
                messages = []
                for row in thread.messages:
                    document = row["document"]
                    if not (
                        type(document["version"]) is int and document["version"] == 1
                        and isinstance(document["metadata"], dict)
                    ):
                        raise ValueError("Invalid archived comment document")
                    preview = CommentThreadMessage.model_validate({**row, "text": document["text"]})
                    fields = preview.model_dump(exclude={"annotation", "text"})
                    messages.append(
                        CommentMessageRecord(pin_id=marker_id, document=document, **fields)
                    )
                if messages[0].id != marker_id:
                    raise ValueError("Missing archived initial comment")
            except (TypeError, KeyError, ValueError) as error:
                raise ReferenceConflictError(
                    "The archived comment history could not be restored"
                ) from error
            if thread.base != base:
                raise ReferenceConflictError(
                    "The anchor moved from the original comment base. "
                    "Restore its base before collapsing it."
                )
            status = thread.status
        else:
            text = anchor.label.strip()
            if not text:
                raise ReferenceConflictError(
                    "Give this anchor a non-empty label before converting it to a comment"
                )
            scope = (anchor.project_id, anchor.id) if isinstance(actor, str) else None
            messages = [CommentMessageRecord(
                id=marker_id,
                pin_id=marker_id,
                document=comment_document(text, owner_scope=scope),
                created_at=comment_time(),
                author_kind="local_agent" if isinstance(actor, ApprovedLocalAgent) else None,
            )]
        await session.delete(anchor)
        await session.flush()
        session.add(
            CommentPinRecord(
                id=marker_id,
                project_id=project_id,
                position=Vector3(*base),
                status=status,
                scene_object_id=association,
            )
        )
        await session.flush()
        session.add_all(messages)
