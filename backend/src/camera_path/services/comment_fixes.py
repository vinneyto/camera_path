"""Durable polling, one-shot execution grants and replay-safe receiver reports."""

from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.models import new_id
from camera_path.persistence.comment_threads import (
    CommentFixRequestRecord as Fix,
)
from camera_path.persistence.comment_threads import (
    CommentMessageRecord as Message,
)
from camera_path.persistence.records import CommentPinRecord as Pin
from camera_path.repositories import ProjectRepository
from camera_path.repositories.exceptions import ReferenceConflictError
from camera_path.services.comment_pins import CommentPin, CommentText, comment_time, to_pin
from camera_path.services.comment_threads import CommentFixRequest, lock_comment_project
from camera_path.services.revisions import advance_project_revision


class FixClaimInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    claim_id: UUID


class FixEventInput(FixClaimInput):
    event_id: UUID
    status: Literal["progress", "succeeded", "failed"]
    text: CommentText


class FixWork(BaseModel):
    request: CommentFixRequest
    pin: CommentPin
    submitted_text: str
    claim_id: UUID


class FixClaim(BaseModel):
    execute: bool
    work: FixWork


def project_requests(project_id: str):
    return (
        select(Fix, Pin)
        .join(Message, Message.id == Fix.message_id)
        .join(Pin, Pin.id == Message.pin_id)
        .where(Pin.project_id == project_id)
    )


async def find_request(session: AsyncSession, project_id: str, request_id: str) -> tuple[Fix, Pin]:
    rows = await session.execute(project_requests(project_id).where(Fix.id == request_id))
    result = rows.one_or_none()
    if result is None:
        raise KeyError(request_id)
    fix, pin = result
    return fix, pin


def owned_claim(fix: Fix, receiver_id: str, data: FixClaimInput) -> None:
    if fix.receiver_id != receiver_id or fix.claim_id != str(data.claim_id):
        raise ReferenceConflictError("This receiver and claim do not own the request")


def to_work(fix: Fix, pin: Pin) -> FixWork:
    assert fix.claim_id is not None
    return FixWork(
        request=CommentFixRequest.model_validate(fix),
        pin=to_pin(pin),
        submitted_text=fix.submitted_text,
        claim_id=UUID(fix.claim_id),
    )


class CommentFixes:
    def __init__(self, repository: ProjectRepository):
        self.sessions = repository.session_factory

    async def poll(self, project_id: str) -> list[str]:
        async with self.sessions() as session:
            ids = await session.scalars(
                project_requests(project_id)
                .with_only_columns(Fix.id)
                .where(Fix.status == "queued")
                .order_by(Fix.created_at, Fix.id)
                .limit(50)
            )
            return list(ids)

    async def get(self, project_id: str, request_id: str, receiver_id: str) -> FixWork:
        async with self.sessions() as session:
            fix, pin = await find_request(session, project_id, request_id)
            if fix.receiver_id != receiver_id:
                raise KeyError(request_id)
            return to_work(fix, pin)

    async def claim(
        self, project_id: str, request_id: str, receiver_id: str, data: FixClaimInput
    ) -> FixClaim:
        async with self.sessions.begin() as session:
            revision = await lock_comment_project(session, project_id)
            fix, pin = await find_request(session, project_id, request_id)
            first = fix.status == "queued"
            if first:
                fix.status = "claimed"
                fix.receiver_id = receiver_id
                fix.claim_id = str(data.claim_id)
                await advance_project_revision(session, project_id, revision)
            else:
                owned_claim(fix, receiver_id, data)
            # Never grant execution on a retry. The original response may have reached
            # a consumer that applied an edit but lost its connection or journal later.
            result = FixClaim(execute=first, work=to_work(fix, pin))
        return result

    async def report(
        self, project_id: str, request_id: str, receiver_id: str, data: FixEventInput
    ) -> CommentFixRequest:
        async with self.sessions.begin() as session:
            revision = await lock_comment_project(session, project_id)
            fix, pin = await find_request(session, project_id, request_id)
            owned_claim(fix, receiver_id, data)
            event_id = str(data.event_id)
            previous = await session.scalar(
                select(Message).where(
                    Message.reply_to_message_id == fix.message_id, Message.event_id == event_id
                )
            )
            if previous is not None:
                if previous.event_status != data.status or previous.text != data.text:
                    raise ReferenceConflictError("Event ID already used for a different report")
                return CommentFixRequest.model_validate(fix)
            if fix.status != "claimed":
                raise ReferenceConflictError("This fix request has already finished")
            progress = data.status == "progress"
            if not progress:
                fix.status = data.status
            session.add(
                Message(
                    id=new_id(),
                    pin_id=pin.id,
                    text=data.text,
                    kind="progress" if progress else "result",
                    created_at=comment_time(),
                    reply_to_message_id=fix.message_id,
                    event_id=event_id,
                    event_status=data.status,
                )
            )
            await advance_project_revision(session, project_id, revision)
        return CommentFixRequest.model_validate(fix)
