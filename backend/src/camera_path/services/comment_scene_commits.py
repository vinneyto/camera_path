"""Atomic publication and same-thread restore of scene-edit commits."""

from uuid import uuid4

from pydantic import Field, ValidationError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.persistence.comment_scene_commits import CommentSceneCommitRecord as Commit
from camera_path.persistence.project_bounds import batch_project_bounds
from camera_path.persistence.records import CommentPinRecord as Pin
from camera_path.persistence.records import ProjectRecord
from camera_path.repositories.exceptions import ProjectNotFoundError, ReferenceConflictError
from camera_path.repositories.scene_object import SceneObjectRepository
from camera_path.services.api_keys import ApprovedLocalAgent, require_destructive_permission
from camera_path.services.comment_events import CommentEvent, CommentEventHub
from camera_path.services.comment_pins import CommentText, append_reply, scoped_pin
from camera_path.services.comment_threads import CommentActor, CommentThreadMessage, to_message
from camera_path.services.revisions import (
    advance_project_revision,
    lock_project_revision,
    require_project_revision,
)
from camera_path.services.scene_commit_commands import (
    SceneCommitCommand,
    SceneCommitDelete,
    SceneCommitExecutor,
    StrictModel,
    command_list,
)


class CommentSceneCommitResult(StrictModel):
    text: CommentText


class PublishCommentSceneCommit(StrictModel):
    forward: list[SceneCommitCommand] = Field(min_length=1, max_length=100)
    result: CommentSceneCommitResult


class CommentSceneCommit(StrictModel):
    id: str
    message_id: str
    published_revision: int
    forward: list[SceneCommitCommand]
    inverse: list[SceneCommitCommand]


class CommentSceneCommitPublication(StrictModel):
    commit: CommentSceneCommit
    message: CommentThreadMessage


class CommentSceneRestore(StrictModel):
    discarded_commit_ids: list[str] = Field(description="Newest discarded commit first.")


def _projected(record: Commit) -> CommentSceneCommit:
    return CommentSceneCommit(
        id=record.id,
        message_id=record.message_id,
        published_revision=record.published_revision,
        forward=command_list.validate_python(record.forward),
        inverse=command_list.validate_python(record.inverse),
    )


def _require_destructive(actor: CommentActor) -> None:
    if isinstance(actor, ApprovedLocalAgent):
        require_destructive_permission(actor.allow_destructive)


class CommentSceneCommits:
    def __init__(self, repository: SceneObjectRepository, events: CommentEventHub):
        self.sessions = repository.sessions
        self.executor = SceneCommitExecutor(repository)
        self.events = events

    async def list(self, project_id: str, pin_id: str) -> tuple[list[CommentSceneCommit], int]:
        async with self.sessions() as session:
            rows = (
                await session.execute(
                    select(ProjectRecord.revision, Pin.id, Commit)
                    .outerjoin(
                        Pin,
                        (Pin.project_id == ProjectRecord.id)
                        & (Pin.id == pin_id)
                        & Pin.suspended_by_anchor_id.is_(None),
                    )
                    .outerjoin(Commit, Commit.pin_id == Pin.id)
                    .where(ProjectRecord.id == project_id)
                    .order_by(Commit.published_revision)
                )
            ).all()
        if not rows:
            raise ProjectNotFoundError(project_id)
        revision, active_pin_id, _ = rows[0]
        if active_pin_id is None:
            raise KeyError("Comment pin not found")
        return [_projected(record) for _, _, record in rows if record is not None], revision

    async def publish(
        self,
        project_id: str,
        pin_id: str,
        expected: int,
        data: PublishCommentSceneCommit,
        actor: CommentActor,
    ) -> tuple[CommentSceneCommitPublication, int]:
        if any(isinstance(op, SceneCommitDelete) for op in data.forward):
            _require_destructive(actor)
        async with (
            self.sessions.begin() as session,
            batch_project_bounds(session, project_id) as bounds,
        ):
            revision = await advance_project_revision(session, project_id, expected)
            await self._require_pin(session, project_id, pin_id)
            forward, inverse = [], []
            for i, op in enumerate(data.forward):
                applied, undo = await self._run(session, project_id, op, f"forward[{i}]", bounds)
                forward.append(applied)
                inverse.append(undo)
            message = append_reply(
                session,
                pin_id,
                data.result.text,
                author_id=actor.user_id,
                author_kind="local_agent" if isinstance(actor, ApprovedLocalAgent) else None,
            )
            await session.flush()
            commit = CommentSceneCommit(
                id=str(uuid4()),
                message_id=message.id,
                published_revision=revision,
                forward=forward,
                inverse=inverse[::-1],
            )
            session.add(Commit(pin_id=pin_id, **commit.model_dump(mode="json", exclude_unset=True)))
            response = CommentSceneCommitPublication(
                commit=commit, message=to_message(message, None, files=[])
            )
        self.events.publish_committed(
            CommentEvent.message("created", project_id, pin_id, message.id)
        )
        return response, revision

    async def restore(
        self,
        project_id: str,
        pin_id: str,
        commit_id: str,
        expected: int,
        actor: CommentActor,
    ) -> tuple[CommentSceneRestore, int]:
        _require_destructive(actor)
        async with (
            self.sessions.begin() as session,
            batch_project_bounds(session, project_id) as bounds,
        ):
            revision = await lock_project_revision(session, project_id)
            if revision is None:
                raise ProjectNotFoundError(project_id)
            require_project_revision(expected, revision)
            await self._require_pin(session, project_id, pin_id)
            selected_revision = await session.scalar(
                select(Commit.published_revision).where(
                    Commit.pin_id == pin_id, Commit.id == commit_id
                )
            )
            if selected_revision is None:
                raise KeyError("Scene commit not found in this thread")
            tail = (
                await session.scalars(
                    select(Commit)
                    .where(Commit.pin_id == pin_id, Commit.published_revision > selected_revision)
                    .order_by(Commit.published_revision.desc())
                )
            ).all()
            for item in tail:
                try:
                    commands = command_list.validate_python(item.inverse)
                except ValidationError as error:
                    raise ReferenceConflictError(
                        f"Commit {item.id} has an invalid inverse"
                    ) from error
                for i, op in enumerate(commands):
                    await self._run(
                        session, project_id, op, f"commit {item.id} inverse[{i}]", bounds, undo=True
                    )
                await session.delete(item)
            if tail:
                revision = await advance_project_revision(session, project_id, expected)
            result = CommentSceneRestore(discarded_commit_ids=[item.id for item in tail])
        return result, revision

    @staticmethod
    async def _require_pin(session: AsyncSession, project_id: str, pin_id: str) -> None:
        try:
            await scoped_pin(session, project_id, pin_id)
        except KeyError as error:
            raise KeyError("Comment pin not found") from error

    async def _run(self, session, project_id, op, location, bounds, *, undo=False):
        try:
            result = await self.executor.execute(session, project_id, op, bounds=bounds, undo=undo)
            # Later commands must see earlier placement edits, not intermediate bounds.
            await session.flush()
            return result
        except (ValueError, KeyError, ReferenceConflictError) as error:
            detail = error.args[0] if isinstance(error, KeyError) else str(error)
            if isinstance(error, ValidationError):
                detail = error.errors(include_url=False, include_input=False)[0]["msg"]
            raise ReferenceConflictError(
                f"{location}: {op.op} scene object {op.object_id}: {detail}"
            ) from error
