"""Job-scoped conversations with optimistic checks for draft edits."""

from datetime import UTC, datetime
from uuid import UUID

from fastapi import Request
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy import select

from camera_path.agent.job_draft_agent import JobDraftAgent, proposal_error
from camera_path.persistence.enums import JobStatus
from camera_path.persistence.records import JobChatTurnRecord
from camera_path.services.job_pass_models import JobDefinition
from camera_path.services.jobs import PassJob
from camera_path.services.library_metadata import LibraryError
from camera_path.services.pass_jobs import PassJobService

HISTORY_TURNS = 20


class JobChatMessage(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    id: UUID
    message: str = Field(min_length=1, max_length=16000)


class JobDraftProposal(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    answer: str = Field(min_length=1, max_length=16000)
    definition: JobDefinition | None


class JobChatTurn(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    message: str
    answer: str


class JobChat(BaseModel):
    job: PassJob
    turns: list[JobChatTurn]


class JobChatService:
    def __init__(self, passes: PassJobService, agent: JobDraftAgent):
        self.passes = passes
        self.sessions = passes.sessions
        self.agent = agent

    @staticmethod
    def _turns(job_id: UUID):
        return select(JobChatTurnRecord).where(JobChatTurnRecord.job_id == str(job_id))

    async def get(self, job_id: UUID, request: Request) -> JobChat:
        job = await self.passes.jobs.get_pass_job(str(job_id), request)
        async with self.sessions() as session:
            turns = await session.scalars(self._turns(job_id).order_by(JobChatTurnRecord.sequence))
            return JobChat(job=job, turns=[JobChatTurn.model_validate(turn) for turn in turns])

    async def send(self, job_id: UUID, data: JobChatMessage, request: Request) -> JobChat:
        snapshot = await self.passes.jobs.get_pass_job(str(job_id), request)
        turns = self._turns(job_id)
        receipt = turns.where(JobChatTurnRecord.id == str(data.id))
        async with self.sessions() as session:
            previous = await session.scalar(receipt)
            recent = (
                await session.scalars(
                    turns.order_by(JobChatTurnRecord.sequence.desc()).limit(HISTORY_TURNS)
                )
            ).all()
        if previous is not None:
            self._check_replay(previous, data)
            return await self.get(job_id, request)
        if snapshot.status != JobStatus.DRAFT:
            raise LibraryError("job_definition_locked", 409)

        history = [
            {"role": role, "content": content}
            for turn in reversed(recent)
            for role, content in (("user", turn.message), ("assistant", turn.answer))
        ]
        saved_definition = snapshot.definition.model_dump(
            mode="json", by_alias=True, exclude_none=True
        )
        raw = await self.agent.propose(saved_definition, history, data.message)
        try:
            proposal = JobDraftProposal.model_validate_json(raw)
        except ValidationError as error:
            raise proposal_error(error) from error

        async with self.sessions.begin() as session:
            job = await self.passes.lock(session, job_id)
            previous = await session.scalar(receipt)
            if previous is not None:
                self._check_replay(previous, data)
            else:
                if job.row.status != JobStatus.DRAFT:
                    raise LibraryError("job_definition_locked", 409)
                latest = await session.scalar(
                    turns.with_only_columns(JobChatTurnRecord.sequence)
                    .order_by(JobChatTurnRecord.sequence.desc())
                    .limit(1)
                )
                if job.row.definition != saved_definition or latest != (
                    recent[0].sequence if recent else None
                ):
                    raise LibraryError("job_draft_changed", 409)
                if proposal.definition is not None:
                    await self.passes.apply_definition(session, job, proposal.definition)
                session.add(
                    JobChatTurnRecord(
                        job_id=str(job_id),
                        id=str(data.id),
                        message=data.message,
                        answer=proposal.answer,
                        created_at=datetime.now(UTC),
                    )
                )
        return await self.get(job_id, request)

    @staticmethod
    def _check_replay(previous: JobChatTurnRecord, data: JobChatMessage) -> None:
        if previous.message != data.message:
            raise LibraryError("job_chat_message_conflict", 409)
