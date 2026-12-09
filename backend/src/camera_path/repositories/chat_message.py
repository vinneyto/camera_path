from __future__ import annotations

from collections import defaultdict

from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.models import ChatHistoryMessage
from camera_path.persistence.enums import ChatRole
from camera_path.persistence.records import (
    ChatJobRecord,
    ChatMessageRecord,
    JobRecord,
    ProjectRecord,
)
from camera_path.repositories.sync import sync_rows


class ChatMessageRepository:
    def __init__(self, session: AsyncSession) -> None:
        self.session = session

    async def clear(self, project_id: str) -> None:
        await self.session.execute(
            update(ProjectRecord)
            .where(ProjectRecord.id == project_id)
            .values(chat_generation=ProjectRecord.chat_generation + 1)
        )
        await self.replace(project_id, [])

    async def list(self, project_id: str) -> list[ChatHistoryMessage]:
        links = defaultdict(list)
        for message_id, job_id in await self.session.execute(
            select(ChatJobRecord.message_id, ChatJobRecord.job_id)
            .join(ChatMessageRecord, ChatMessageRecord.id == ChatJobRecord.message_id)
            .join(JobRecord, JobRecord.id == ChatJobRecord.job_id)
            .where(ChatMessageRecord.project_id == project_id)
            .order_by(JobRecord.created_at, JobRecord.id)
        ):
            links[message_id].append(job_id)
        records = await self.session.scalars(
            select(ChatMessageRecord)
            .where(ChatMessageRecord.project_id == project_id)
            .order_by(ChatMessageRecord.position)
        )
        return [
            ChatHistoryMessage(
                id=item.id,
                role=item.role.value,
                content=item.content,
                job_ids=links[item.id],
                **(item.context or {}),
            )
            for item in records
        ]

    async def replace(self, project_id: str, messages: list[ChatHistoryMessage]) -> None:
        await sync_rows(
            self.session,
            ChatMessageRecord,
            project_id,
            [
                dict(
                    id=item.id,
                    project_id=project_id,
                    position=position,
                    role=ChatRole(item.role),
                    content=item.content,
                    context=item.model_dump(
                        mode="json", include={"selected_object", "attachments"}
                    ),
                )
                for position, item in enumerate(messages)
            ],
            ordered=True,
        )
