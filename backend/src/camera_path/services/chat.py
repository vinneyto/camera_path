from sqlalchemy import text

from camera_path.models import ChatHistoryMessage, ChatMessage, ChatSelection, Project
from camera_path.persistence.records import LegacyChatTurnReceipt, ProjectRecord, SceneObjectRecord
from camera_path.repositories.chat_message import ChatMessageRepository
from camera_path.services.base import ServiceBase
from camera_path.services.chat_attachments import ChatAttachments
from camera_path.services.revisions import require_project_revision


class ChatMessageConflictError(RuntimeError):
    pass


class ChatService(ServiceBase):
    def __init__(self, repository, library=None):
        super().__init__(repository)
        self.attachments = ChatAttachments(repository, library) if library else None

    async def replay_legacy_turn(
        self, project_id: str, data: ChatMessage, expected_revision: int
    ) -> tuple[Project, ChatHistoryMessage] | None:
        """Honor old receipts without ever starting another turn for those IDs."""
        async with self.repository.session_factory() as session:
            # Read the receipt, generation and chat messages in the same snapshot.
            await session.execute(text("BEGIN"))
            receipt = await session.get(LegacyChatTurnReceipt, (project_id, data.id))
            if receipt is None:
                return None
            record = await session.get(ProjectRecord, project_id)
            assert record is not None  # The receipt is owned by this project.
            require_project_revision(expected_revision, record.revision)
            draft = await self.repository._load(session, project_id)
            if receipt.generation != record.chat_generation or not any(
                message.id == data.id for message in draft.chat_history
            ):
                raise ChatMessageConflictError("This message belongs to an earlier chat.")
            reply = next(
                (message for message in draft.chat_history if message.id == receipt.reply_id), None
            )
            if reply is None:
                raise ChatMessageConflictError(
                    "This turn was already submitted. Its reply is unavailable."
                )
        await self.prepare_user_message(
            draft, data.id, data.message, data.selected_object_id, data.attachment_ids
        )
        return draft, reply

    async def selection(self, draft, selected_id):
        if selected_id is None:
            return None
        if selected_id.startswith("anchor:"):
            resource_id = selected_id.removeprefix("anchor:")
            anchor = draft.anchors.get(resource_id)
            if anchor is None:
                raise ValueError("Selected anchor no longer exists")
            return ChatSelection(
                scene_object_id=selected_id,
                kind="anchor",
                resource_id=resource_id,
                name=anchor.label,
            )
        if selected_id == "trajectory":
            return ChatSelection(
                scene_object_id=selected_id,
                kind="trajectory",
                resource_id=draft.id,
                name="Trajectory",
            )
        async with self.repository.session_factory() as session:
            obj = await session.get(SceneObjectRecord, selected_id)
            if obj is None or obj.project_id != draft.id:
                raise ValueError("Selected object no longer exists in this project")
            return ChatSelection(
                scene_object_id=selected_id, kind="model", resource_id=obj.id, name=obj.name
            )

    async def _save_chat(self, draft: Project, expected: int) -> Project:
        async with self._transaction(draft, expected) as session:
            await ChatMessageRepository(session).replace(draft.id, draft.chat_history)
        return draft

    async def clear_chat(self, project_id: str) -> Project:
        draft = await self.repository.get(project_id)
        draft.chat_history.clear()
        async with self._transaction(draft, draft.revision) as session:
            await ChatMessageRepository(session).clear(project_id)
        return draft

    async def save_user_message(
        self,
        project_id: str,
        message_id: str,
        content: str,
        selected_object_id=None,
        attachment_ids=None,
    ) -> Project:
        draft = await self.repository.get(project_id)
        message, is_new = await self.prepare_user_message(
            draft, message_id, content, selected_object_id, attachment_ids
        )
        if not is_new:
            return draft
        draft.chat_history.append(message)
        return await self._save_chat(draft, draft.revision)

    async def prepare_user_message(
        self,
        draft: Project,
        message_id: str,
        content: str,
        selected_object_id: str | None,
        attachment_ids: list[str] | None,
    ) -> tuple[ChatHistoryMessage, bool]:
        """Validate a message against the draft without persisting it."""
        existing = next(
            (message for message in draft.chat_history if message.id == message_id),
            None,
        )
        if existing is not None:
            if (
                existing.role != "user"
                or existing.content != content
                or (existing.selected_object.scene_object_id if existing.selected_object else None)
                != selected_object_id
                or [a.id for a in existing.attachments] != (attachment_ids or [])
            ):
                raise ChatMessageConflictError(f"chat message id {message_id} is already used")
            return existing, False
        selection = await self.selection(draft, selected_object_id)
        attachments = (
            await self.attachments.describe(draft.id, attachment_ids or [])
            if self.attachments
            else []
        )
        message = ChatHistoryMessage(
            id=message_id,
            role="user",
            content=content,
            selected_object=selection,
            attachments=attachments,
        )
        return message, True
