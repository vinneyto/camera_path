"""Durable polling, one-shot execution grants and replay-safe receiver reports."""

import hashlib
import hmac
import secrets
from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StringConstraints
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.models import new_id
from camera_path.persistence.comment_threads import CommentFixOperationRecord as Operation
from camera_path.persistence.comment_threads import CommentFixRequestRecord as Fix
from camera_path.persistence.comment_threads import CommentMessageRecord as Message
from camera_path.persistence.records import CommentPinRecord as Pin
from camera_path.persistence.records import SceneObjectRecord
from camera_path.repositories import ProjectRepository
from camera_path.repositories.exceptions import ReferenceConflictError
from camera_path.repositories.scene_object import SceneObjectRepository
from camera_path.services.comment_pins import CommentPin, CommentText, comment_time, to_pin
from camera_path.services.comment_threads import CommentFixRequest, lock_comment_project
from camera_path.services.revisions import advance_project_revision
from camera_path.services.scene_objects import SceneObjectUpdate


class FixClaimInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    claim_id: UUID


class FixEventInput(FixClaimInput):
    event_id: UUID
    # Legacy terminal reports are accepted only as exact retries of previously saved events.
    status: Literal["progress", "succeeded", "failed"]
    text: CommentText


class FixDispositionInput(FixClaimInput):
    event_id: UUID
    disposition: Literal["stop", "confirm_applied"]
    # Explicit null attests that recovery did not observe a committed edit. A write racing
    # the disposition causes a conflict rather than finalizing on stale evidence.
    observed_operation_id: UUID | None
    text: CommentText


class FixOperationInput(FixClaimInput):
    operation_id: UUID
    operation: Literal["rename_scene_object"]
    object_id: str
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]


class FixOperationReceipt(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    operation_id: UUID
    operation: Literal["rename_scene_object"] = "rename_scene_object"
    object_id: str
    before_name: str
    name: str
    revision: int


class FixWork(BaseModel):
    request: CommentFixRequest
    pin: CommentPin
    submitted_text: str
    claim_id: UUID
    operation: FixOperationReceipt | None


class FixClaim(BaseModel):
    execute: bool
    work: FixWork
    execution_token: str | None = Field(default=None, repr=False)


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


def to_work(fix: Fix, pin: Pin, receipt: Operation | None) -> FixWork:
    assert fix.claim_id is not None
    return FixWork(
        request=CommentFixRequest.model_validate(fix),
        pin=to_pin(pin),
        submitted_text=fix.submitted_text,
        claim_id=UUID(fix.claim_id),
        operation=FixOperationReceipt.model_validate(receipt) if receipt is not None else None,
    )


class CommentFixes:
    def __init__(self, repository: ProjectRepository):
        self.sessions = repository.session_factory
        self.scene_objects = SceneObjectRepository(self.sessions)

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

    async def held(self, project_id: str, receiver_id: str, after: str | None) -> list[str]:
        async with self.sessions() as session:
            query = (
                project_requests(project_id)
                .with_only_columns(Fix.id)
                .where(Fix.status == "claimed", Fix.receiver_id == receiver_id)
                .order_by(Fix.id)
                .limit(50)
            )
            if after is not None:
                query = query.where(Fix.id > after)
            return list(await session.scalars(query))

    async def get(self, project_id: str, request_id: str, receiver_id: str) -> FixWork:
        async with self.sessions() as session:
            item = (
                await session.execute(
                    project_requests(project_id)
                    .add_columns(Operation)
                    .outerjoin(Operation, Operation.request_id == Fix.id)
                    .where(Fix.id == request_id, Fix.receiver_id == receiver_id)
                )
            ).one_or_none()
            if item is None:
                raise KeyError(request_id)
            return to_work(*item)

    async def claim(
        self, project_id: str, request_id: str, receiver_id: str, data: FixClaimInput
    ) -> FixClaim:
        async with self.sessions.begin() as session:
            revision = await lock_comment_project(session, project_id)
            fix, pin = await find_request(session, project_id, request_id)
            first = fix.status == "queued"
            token = None
            receipt = None
            if first:
                fix.status = "claimed"
                fix.receiver_id = receiver_id
                fix.claim_id = str(data.claim_id)
                token = secrets.token_urlsafe(32)
                fix.execution_token_sha256 = hashlib.sha256(token.encode()).hexdigest()
                await advance_project_revision(session, project_id, revision)
            else:
                owned_claim(fix, receiver_id, data)
                receipt = await session.get(Operation, request_id)
            # Never grant execution on a retry. The original response may have reached
            # a consumer that applied an edit but lost its connection or journal later.
            result = FixClaim(execute=first, work=to_work(fix, pin, receipt), execution_token=token)
        return result

    async def operate(
        self,
        project_id: str,
        request_id: str,
        receiver_id: str,
        data: FixOperationInput,
        token: str,
        expected: int,
    ) -> FixOperationReceipt:
        async with self.sessions.begin() as session:
            await lock_comment_project(session, project_id)
            fix, _ = await find_request(session, project_id, request_id)
            owned_claim(fix, receiver_id, data)
            if (
                not fix.execution_token_sha256
                or len(token) != 43
                or not hmac.compare_digest(
                    fix.execution_token_sha256, hashlib.sha256(token.encode()).hexdigest()
                )
            ):
                raise ReferenceConflictError("Original execution grant required")
            previous = await session.get(Operation, request_id)
            operation_id = str(data.operation_id)
            if previous is not None:
                if (
                    previous.operation_id,
                    previous.object_id,
                    previous.name,
                    previous.revision,
                ) != (
                    operation_id,
                    data.object_id,
                    data.name,
                    expected + 1,
                ):
                    raise ReferenceConflictError(
                        "A different operation already committed for this claim"
                    )
                return FixOperationReceipt.model_validate(previous)
            if fix.status != "claimed":
                raise ReferenceConflictError("This fix request has already finished")
            revision = await advance_project_revision(session, project_id, expected)
            target = await session.scalar(
                select(SceneObjectRecord).where(
                    SceneObjectRecord.project_id == project_id,
                    SceneObjectRecord.id == data.object_id,
                )
            )
            if target is None:
                raise KeyError(data.object_id)
            before_name = target.name
            change = SceneObjectUpdate(name=data.name)
            record = await self.scene_objects.update(
                session, project_id, target.id, change.model_dump(exclude_unset=True)
            )
            # Atomic guard: the revision, edit and one-per-request receipt commit together.
            # There is no external side effect or later callback to replay.
            receipt = Operation(
                request_id=request_id,
                operation_id=operation_id,
                object_id=record.id,
                before_name=before_name,
                name=record.name,
                revision=revision,
            )
            session.add(receipt)
        return FixOperationReceipt.model_validate(receipt)

    async def report(
        self,
        project_id: str,
        request_id: str,
        receiver_id: str,
        data: FixEventInput | FixDispositionInput,
    ) -> CommentFixRequest:
        async with self.sessions.begin() as session:
            revision = await lock_comment_project(session, project_id)
            fix, pin = await find_request(session, project_id, request_id)
            owned_claim(fix, receiver_id, data)
            if isinstance(data, FixDispositionInput):
                operation = await session.get(Operation, request_id)
                observed = str(data.observed_operation_id) if data.observed_operation_id else None
                if observed != (operation.operation_id if operation is not None else None):
                    raise ReferenceConflictError(
                        "Observed operation does not match; inspect the request again"
                    )
                if data.disposition == "confirm_applied" and operation is None:
                    raise ReferenceConflictError("There is no committed operation to confirm")
                status = "succeeded" if data.disposition == "confirm_applied" else "failed"
                event_status = data.disposition
            else:
                status = event_status = data.status
            event_id = str(data.event_id)
            previous = await session.scalar(
                select(Message).where(
                    Message.reply_to_message_id == fix.message_id, Message.event_id == event_id
                )
            )
            if previous is not None:
                if previous.event_status != event_status or previous.text != data.text:
                    raise ReferenceConflictError("Event ID already used for a different report")
                return CommentFixRequest.model_validate(fix)
            if fix.status != "claimed":
                raise ReferenceConflictError("This fix request has already finished")
            progress = status == "progress"
            if not progress:
                if isinstance(data, FixEventInput):
                    raise ReferenceConflictError("Use a disposition to finish a fix request")
                fix.status = status
            session.add(
                Message(
                    id=new_id(),
                    pin_id=pin.id,
                    text=data.text,
                    kind="progress" if progress else "result",
                    created_at=comment_time(),
                    reply_to_message_id=fix.message_id,
                    event_id=event_id,
                    event_status=event_status,
                )
            )
            await advance_project_revision(session, project_id, revision)
        return CommentFixRequest.model_validate(fix)
