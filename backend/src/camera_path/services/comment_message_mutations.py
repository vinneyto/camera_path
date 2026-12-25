"""Revision-checked mutations of existing messages and their private screenshots."""

from sqlalchemy import delete, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.persistence.comment_annotations import CommentAnnotationRecord as Attachment
from camera_path.persistence.comment_annotations import CommentMessageAttachmentRecord
from camera_path.persistence.comment_files import CommentFileOriginalRecord
from camera_path.persistence.comment_proposals import CommentToolActivityRecord
from camera_path.persistence.comment_threads import CommentMessageRecord as Message
from camera_path.persistence.enums import CommentThreadStatus
from camera_path.persistence.records import CommentPinRecord as Pin
from camera_path.persistence.records import ProjectRecord
from camera_path.repositories import ProjectNotFoundError
from camera_path.repositories.exceptions import ReferenceConflictError
from camera_path.services.comment_annotations import CommentAnnotationCreate, decode_png
from camera_path.services.comment_events import CommentEvent
from camera_path.services.comment_pins import comment_time, initial_message, scoped_pin
from camera_path.services.comment_project_links import comment_project_link
from camera_path.services.comment_threads import (
    CommentThreads,
    CommentThreadSubmission,
    to_submission,
    with_attachment,
)
from camera_path.services.io import blocking_io
from camera_path.services.library_storage import LibraryStorageError
from camera_path.services.revisions import advance_project_revision, require_project_revision


class CommentMessageMutations:
    def __init__(self, threads: CommentThreads):
        self.sessions = threads.sessions
        self.annotations = threads.annotations
        self.files = threads.files
        self.events = threads.events

    @staticmethod
    async def _target(
        session: AsyncSession, project_id: str, pin_id: str, message_id: str
    ) -> tuple[Pin, Message, Attachment | None]:
        pin = await scoped_pin(session, project_id, pin_id)
        target = (
            await session.execute(
                with_attachment(
                    select(Message, Attachment).join(Pin, Message.pin_id == Pin.id)
                ).where(Message.pin_id == pin.id, Message.id == message_id)
            )
        ).one_or_none()
        if target is None:
            raise KeyError(message_id)
        message, attachment = target
        if await session.get(CommentToolActivityRecord, message.id) is not None:
            raise ReferenceConflictError("Tool activity is managed by the server")
        return pin, message, attachment

    async def _submission(
        self, session: AsyncSession, pin: Pin, message: Message, attachment: Attachment | None
    ) -> CommentThreadSubmission:
        first = message if message.id == pin.id else await initial_message(session, pin.id)
        files = await self.files.for_message(session, pin.project_id, message.id)
        link = await comment_project_link(session, message.id)
        return to_submission(pin, message, attachment, first.text, files, link)

    @staticmethod
    async def _revoke(session: AsyncSession, attachment: Attachment) -> None:
        await session.execute(
            delete(CommentMessageAttachmentRecord).where(
                CommentMessageAttachmentRecord.message_id == attachment.message_id,
                CommentMessageAttachmentRecord.asset_id == attachment.asset_id,
            )
        )
        # Clear the historical Library download locator as well as the live link.
        # The existing Library reaper removes the bytes after access has been revoked.
        attachment.project_id = None

    async def edit(
        self, project_id: str, pin_id: str, message_id: str, expected: int, text: str
    ) -> tuple[CommentThreadSubmission, int]:
        events = []
        async with self.sessions.begin() as session:
            revision = await advance_project_revision(session, project_id, expected)
            pin, message, attachment = await self._target(session, project_id, pin_id, message_id)
            if message.text != text:
                message.text = text
                message.edited_at = comment_time()
                message.version += 1
                message.hermes_pending = False
                if message.id == pin.id:
                    events.append(CommentEvent.comment("updated", project_id, pin.id))
                events.append(CommentEvent.message("updated", project_id, pin.id, message.id))
            result = await self._submission(session, pin, message, attachment)
        if events:
            self.events.publish_committed(*events)
        return result, revision

    async def delete(self, project_id: str, pin_id: str, message_id: str, expected: int) -> int:
        events = []
        async with self.sessions.begin() as session:
            revision = await advance_project_revision(session, project_id, expected)
            pin, message, attachment = await self._target(session, project_id, pin_id, message_id)
            if message.id == pin.id:
                # A private reply must never become the public first note.
                raise ReferenceConflictError("Delete the pin to remove its first message")
            if message.is_solution and pin.status == CommentThreadStatus.DONE:
                latest_solution = await session.scalar(
                    select(Message.id)
                    .where(Message.pin_id == pin.id, Message.is_solution.is_(True))
                    .order_by(func.coalesce(Message.display_sequence, Message.sequence).desc())
                    .limit(1)
                )
                if message.id == latest_solution:
                    pin.status = CommentThreadStatus.NOT_IN_PROGRESS
                    events.append(CommentEvent.comment("updated", project_id, pin.id))
            if attachment is not None:
                await self._revoke(session, attachment)
            await session.execute(
                update(CommentFileOriginalRecord)
                .where(
                    CommentFileOriginalRecord.project_id == project_id,
                    CommentFileOriginalRecord.message_id == message.id,
                )
                .values(project_id=None)
            )
            # Leave the submission receipt: an old create/append retry must not resurrect this row.
            await session.delete(message)
            events.append(CommentEvent.message("deleted", project_id, pin.id, message.id))
        self.events.publish_committed(*events)
        return revision

    async def attach(
        self,
        project_id: str,
        pin_id: str,
        message_id: str,
        expected: int,
        data: CommentAnnotationCreate,
    ) -> tuple[CommentThreadSubmission, int]:
        async with self.sessions() as session:
            current = await session.scalar(
                select(ProjectRecord.revision).where(ProjectRecord.id == project_id)
            )
            if current is None:
                raise ProjectNotFoundError(project_id)
            require_project_revision(expected, current)
            _, _, attachment = await self._target(session, project_id, pin_id, message_id)
            self._require_empty_attachment(attachment)

        raw, digest = await blocking_io(lambda: decode_png(data.png_base64))
        try:
            async with (
                self.annotations.stage(data, raw, digest) as staged,
                self.sessions.begin() as session,
            ):
                revision = await advance_project_revision(session, project_id, expected)
                pin, message, attachment = await self._target(
                    session, project_id, pin_id, message_id
                )
                self._require_empty_attachment(attachment)
                owner = await self.annotations.publish(
                    session, staged, project_id, pin.id, message.id
                )
                message.version += 1
                message.hermes_pending = False
                result = await self._submission(session, pin, message, owner)
                event = CommentEvent.message("updated", project_id, pin.id, message.id)
            self.events.publish_committed(event)
        except OSError as error:
            raise LibraryStorageError("Comment annotation storage unavailable") from error
        return result, revision

    @staticmethod
    def _require_empty_attachment(attachment: Attachment | None) -> None:
        if attachment is not None:
            raise ReferenceConflictError("Remove the existing screenshot before attaching another")

    async def detach(self, project_id: str, pin_id: str, message_id: str, expected: int) -> int:
        async with self.sessions.begin() as session:
            revision = await advance_project_revision(session, project_id, expected)
            pin, message, attachment = await self._target(session, project_id, pin_id, message_id)
            if attachment is None:
                raise KeyError(message_id)
            await self._revoke(session, attachment)
            message.version += 1
            message.hermes_pending = False
            event = CommentEvent.message("updated", project_id, pin.id, message.id)
        self.events.publish_committed(event)
        return revision
