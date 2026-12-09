"""Persist a Hermes turn exactly once across requests and process restarts."""

from dataclasses import dataclass

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.models import ChatHistoryMessage, ChatMessage, Project, new_id
from camera_path.persistence.records import ChatMessageRecord, HermesChatTurnRecord, ProjectRecord
from camera_path.repositories import ProjectNotFoundError, ProjectRepository
from camera_path.repositories.chat_message import ChatMessageRepository
from camera_path.services.chat import ChatMessageConflictError, ChatService
from camera_path.services.revisions import advance_project_revision, require_project_revision
from camera_path.trajectory import validate_project


@dataclass(frozen=True)
class HermesTurn:
    project: Project
    message: ChatHistoryMessage
    generation: int
    reply_id: str
    saved_reply: ChatHistoryMessage | None = None


async def _project_record(session: AsyncSession, project_id: str) -> ProjectRecord:
    project = await session.get(ProjectRecord, project_id)
    if project is None:
        raise ProjectNotFoundError(project_id)
    return project


def _saved_reply(
    draft: Project, generation: int, claim: HermesChatTurnRecord
) -> ChatHistoryMessage:
    if claim.generation != generation or not any(
        item.id == claim.message_id for item in draft.chat_history
    ):
        raise ChatMessageConflictError("This message belongs to an earlier chat.")
    reply = next((item for item in draft.chat_history if item.id == claim.reply_id), None)
    if reply is None:
        raise ChatMessageConflictError(
            "This turn was already submitted to Hermes. Its reply is unavailable."
        )
    return reply


class HermesTurnStore:
    def __init__(self, repository: ProjectRepository, chat: ChatService) -> None:
        self.repository = repository
        self.chat = chat

    async def replay(
        self, project_id: str, data: ChatMessage, expected_revision: int | None
    ) -> tuple[Project, ChatHistoryMessage] | None:
        async with self.repository.session_factory() as session:
            # Keep the claim, chat generation and current project in the same read snapshot.
            await session.execute(text("BEGIN"))
            claim = await session.get(HermesChatTurnRecord, (project_id, data.id))
            if claim is None:
                return None
            record = await _project_record(session, project_id)
            if expected_revision is not None:
                require_project_revision(expected_revision, record.revision)
            draft = await self.repository._load(session, project_id)
            reply = _saved_reply(draft, record.chat_generation, claim)

        await self.chat.prepare_user_message(
            draft, data.id, data.message, data.selected_object_id, data.attachment_ids
        )
        return draft, reply

    async def start(
        self, project_id: str, data: ChatMessage, expected_revision: int | None = None
    ) -> HermesTurn:
        draft = await self.repository.get(project_id)
        if expected_revision is not None:
            require_project_revision(expected_revision, draft.revision)
        message, is_new = await self.chat.prepare_user_message(
            draft, data.id, data.message, data.selected_object_id, data.attachment_ids
        )
        if is_new:
            validate_project(draft)

        # Record the attempt and its user message together before taking any upstream action.
        async with self.repository.session_factory.begin() as session:
            await session.execute(text("BEGIN IMMEDIATE"))
            project = await _project_record(session, project_id)
            require_project_revision(draft.revision, project.revision)
            generation = project.chat_generation
            claim = await session.get(HermesChatTurnRecord, (project_id, data.id))
            if claim is not None:
                reply = _saved_reply(draft, generation, claim)
                return HermesTurn(draft, message, generation, claim.reply_id, reply)

            reply_id = new_id()
            if is_new:
                if await session.get(ChatMessageRecord, data.id) is not None:
                    raise ChatMessageConflictError("This message ID is already in use.")
                draft.chat_history.append(message)
                draft.revision = await advance_project_revision(session, project_id, draft.revision)
                await ChatMessageRepository(session).replace(project_id, draft.chat_history)
            session.add(
                HermesChatTurnRecord(
                    project_id=project_id,
                    message_id=data.id,
                    generation=generation,
                    reply_id=reply_id,
                )
            )
        return HermesTurn(draft, message, generation, reply_id)

    async def finish(self, turn: HermesTurn, answer: str) -> Project:
        project_id = turn.project.id
        async with self.repository.session_factory.begin() as session:
            await session.execute(text("BEGIN IMMEDIATE"))
            record = await _project_record(session, project_id)
            if record.chat_generation != turn.generation:
                raise ChatMessageConflictError("Chat was cleared while Hermes was replying.")
            # Load state again because Hermes may have changed the project through MCP.
            draft = await self.repository._load(session, project_id)
            if not any(item.id == turn.message.id for item in draft.chat_history):
                raise ChatMessageConflictError("The user message is no longer in this chat.")
            draft.chat_history.append(
                ChatHistoryMessage(id=turn.reply_id, role="assistant", content=answer)
            )
            draft.revision = await advance_project_revision(session, project_id, draft.revision)
            await ChatMessageRepository(session).replace(project_id, draft.chat_history)
        return draft
