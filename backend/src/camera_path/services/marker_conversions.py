"""Reversible marker conversions serialized with project writes."""

import hashlib
from math import isfinite
from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, FiniteFloat, ValidationError
from sqlalchemy import insert, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.models import Anchor
from camera_path.persistence.comment_annotations import (
    CommentAnnotationRecord,
    CommentMessageAttachmentRecord,
)
from camera_path.persistence.comment_threads import CommentMessageRecord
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
from camera_path.services.comment_events import CommentEvent, CommentEventHub
from camera_path.services.comment_pins import (
    CommentPin,
    append_reply,
    initial_message,
    scoped_pin,
    to_pin,
)
from camera_path.services.comment_scene_view import CommentSceneView
from camera_path.services.comment_threads import CommentActor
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


class ArchivedThreadBase(BaseModel):
    base: tuple[FiniteFloat, FiniteFloat, FiniteFloat]


class LegacyArchivedMessage(BaseModel):
    id: str
    text: str
    created_at: int | None
    edited_at: int | None
    is_solution: bool
    author_kind: Literal["local_agent"] | None = None
    scene_view: CommentSceneView | None = None


class LegacyArchivedThread(ArchivedThreadBase):
    """Early conversions deleted the live rows and kept their only copy here."""

    status: CommentThreadStatus
    messages: list[LegacyArchivedMessage] = Field(min_length=1)


class MarkerConversions:
    def __init__(self, repository: ProjectRepository, events: CommentEventHub | None = None):
        self.sessions = repository.session_factory
        self.events = events or CommentEventHub()

    async def convert(
        self,
        project_id: str,
        expected: int,
        data: MarkerConversion,
        *,
        actor: CommentActor,
    ) -> tuple[MarkerConversionReceipt, int]:
        client_id = str(data.client_conversion_id)
        digest = hashlib.sha256(data.model_dump_json().encode()).hexdigest()
        events = []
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
                    events.append(CommentEvent.comment("deleted", project_id, data.marker_id))
                else:
                    new_message_id = await self._collapse_anchor(
                        session, project_id, data.marker_id, actor=actor
                    )
                    events.append(CommentEvent.comment("created", project_id, data.marker_id))
                    if new_message_id is not None:
                        events.append(
                            CommentEvent.message(
                                "created", project_id, data.marker_id, new_message_id
                            )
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
                    marker = to_pin(pin, (await initial_message(session, pin.id)).text)
        if events:
            self.events.publish_committed(*events)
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
                # The suspended pin owns all messages and status. Retain only the
                # position needed to detect a subsequently moved anchor.
                snapshot=ArchivedThreadBase(base=pin.position.as_tuple()).model_dump(mode="json"),
            )
        )
        # Keep the original messages and private attachments. The archive owns the
        # inactive thread, including the cascade on true deletion.
        await session.flush()
        pin.suspended_by_anchor_id = marker_id
        # Restoring the same pin later cannot revive work for its prior lifetime.
        pin.hermes_turn_message_id = None
        await session.execute(
            update(CommentMessageRecord)
            .where(
                CommentMessageRecord.pin_id == pin.id, CommentMessageRecord.hermes_pending.is_(True)
            )
            .values(hermes_pending=False)
        )

    async def _collapse_anchor(
        self,
        session: AsyncSession,
        project_id: str,
        marker_id: str,
        *,
        actor: CommentActor,
    ) -> str | None:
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
        association = archive.scene_object_id if archive else None
        legacy = None
        if archive:
            try:
                saved_base = ArchivedThreadBase.model_validate(archive.snapshot).base
                if suspended is None:
                    legacy = LegacyArchivedThread.model_validate(archive.snapshot)
            except ValidationError as error:
                raise ReferenceConflictError(
                    "The archived comment history could not be restored"
                ) from error
            if saved_base != base:
                raise ReferenceConflictError(
                    "The anchor moved from the original comment base. "
                    "Restore its base before collapsing it."
                )
        if suspended is not None:
            # Unlink before deleting the archive; this is a restore, not its deletion cascade.
            suspended.suspended_by_anchor_id = None
            await session.flush()
            await session.delete(anchor)
            await session.flush()
            return None
        if legacy is not None and legacy.messages[0].id != marker_id:
            raise ReferenceConflictError("The archived comment has no initial note")
        text = anchor.label.strip()
        if legacy is None and not text:
            raise ReferenceConflictError(
                "Give this anchor a non-empty label before converting it to a comment"
            )
        await session.delete(anchor)
        await session.flush()
        session.add(
            CommentPinRecord(
                id=marker_id,
                project_id=project_id,
                position=Vector3(*base),
                status=legacy.status if legacy is not None else CommentThreadStatus.NOT_IN_PROGRESS,
                scene_object_id=association,
            )
        )
        await session.flush()
        if legacy is None:
            message = append_reply(
                session,
                marker_id,
                text,
                author_id=actor.user_id,
                author_kind="local_agent" if isinstance(actor, ApprovedLocalAgent) else None,
                message_id=marker_id,
            )
            return message.id
        else:
            # Preserve the snapshot's posting order, IDs, and timestamps. Its former
            # author flags don't establish any account identity.
            session.add_all(
                CommentMessageRecord(pin_id=marker_id, **message.model_dump(mode="json"))
                for message in legacy.messages
            )
            await session.flush()
            await session.execute(
                insert(CommentMessageAttachmentRecord).from_select(
                    ["message_id", "asset_id"],
                    select(CommentAnnotationRecord.message_id, CommentAnnotationRecord.asset_id)
                    .join(
                        CommentMessageRecord,
                        (CommentMessageRecord.id == CommentAnnotationRecord.message_id)
                        & (CommentMessageRecord.pin_id == CommentAnnotationRecord.pin_id),
                    )
                    .where(
                        CommentAnnotationRecord.project_id == project_id,
                        CommentAnnotationRecord.pin_id == marker_id,
                    ),
                )
            )
        return None
