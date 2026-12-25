"""Server-owned scope, graph reads and proposal publication for one Hermes job."""

import json
from contextlib import AsyncExitStack, asynccontextmanager
from dataclasses import dataclass
from typing import Annotated

from pydantic import Field, StringConstraints, ValidationError
from sqlalchemy import select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.persistence.comment_threads import CommentMessageRecord as Message
from camera_path.persistence.enums import CommentThreadStatus as Status
from camera_path.persistence.hermes_comment_jobs import HermesCommentJob as Job
from camera_path.persistence.records import (
    CommentPinRecord as Pin,
)
from camera_path.persistence.records import (
    LibraryAssetFileRecord as AssetFile,
)
from camera_path.persistence.records import (
    LibraryAssetRecord as Asset,
)
from camera_path.persistence.records import (
    ProjectRecord,
)
from camera_path.persistence.records import (
    SceneObjectRecord as Placement,
)
from camera_path.repositories.exceptions import ReferenceConflictError, RevisionConflictError
from camera_path.services.comment_events import CommentEvent, CommentEventHub
from camera_path.services.comment_pins import append_reply, comment_time
from camera_path.services.comment_scene_diffs import (
    CommentSceneDiff,
    CommentSceneDiffs,
    ReplaceCommentSceneDiff,
    present,
)
from camera_path.services.io import finish_on_cancel
from camera_path.services.revisions import advance_project_revision, lock_project_revision
from camera_path.services.scene_diff_operations import (
    SceneDiffDeleteLight,
    SceneDiffDeleteModel,
    SceneDiffObject,
    SceneDiffUpdateLight,
    SceneDiffUpdateModel,
    require_unreferenced_placement,
)

ACTIVE = ("starting", "running", "published")
NOTES = {
    "unsupported": "No proposal was saved: this request is outside the graph-only agent's scope.",
    "ambiguous": "The comment agent could not confirm a proposal. No changes were applied.",
    "failed": "The comment agent stopped without saving a proposal. No changes were applied.",
    "stale": "No proposal was saved: the scene, thread or proposal changed during processing.",
}


class ToolRejected(Exception):
    """Safe, content-free reason returned over the private protocol."""


class JobStale(ToolRejected):
    pass


class ProposalArgs(SceneDiffObject):
    operations: list[dict] = Field(min_length=1, max_length=64)
    summary: Annotated[
        str, StringConstraints(strict=True, strip_whitespace=True, min_length=1, max_length=500)
    ]


@dataclass(frozen=True)
class BoundJob:
    id: str
    project_id: str
    pin_id: str
    message_id: str
    message_version: int
    author_id: str

    @classmethod
    def from_record(cls, job: Job):
        return cls(
            job.id, job.project_id, job.pin_id, job.message_id, job.message_version, job.author_id
        )


class HermesCommentWork:
    def __init__(self, proposals: CommentSceneDiffs, events: CommentEventHub):
        self.proposals = proposals
        self.sessions = proposals.sessions
        self.events = events

    @asynccontextmanager
    async def _commit(self, events=(), *, confirm=None):
        async with AsyncExitStack() as transaction:
            session = await transaction.enter_async_context(self.sessions.begin())
            yield session
            await session.flush()  # Preparation is cancellable; an in-flight commit is not.

            async def settle():
                await transaction.aclose()
                if confirm is not None:
                    await confirm()
                self.events.publish_committed(*events)

            await finish_on_cancel(settle())

    async def claim_next(self) -> BoundJob | None:
        async with self.sessions.begin() as session:
            candidate = (
                select(Job.id)
                .where(Job.state == "queued")
                .order_by(Job.admitted_at, Job.id)
                .limit(1)
            ).scalar_subquery()
            row = await session.scalar(
                update(Job)
                .where(Job.id == candidate, Job.state == "queued")
                .values(state="starting")
                .returning(Job)
            )
            return BoundJob.from_record(row) if row is not None else None

    async def recover_interrupted(self) -> None:
        # Called with the single dispatcher lock, before claiming any queued job.
        async with self.sessions() as session:
            interrupted = [
                BoundJob.from_record(row)
                for row in await session.scalars(select(Job).where(Job.state.in_(ACTIVE)))
            ]
        for bound in interrupted:
            await self.finish(bound, "failed")

    @staticmethod
    async def _job(session: AsyncSession, bound: BoundJob) -> Job | None:
        job = await session.get(Job, bound.id)
        if job is not None and BoundJob.from_record(job) == bound:
            return job
        return None

    @staticmethod
    async def _message(session: AsyncSession, bound: BoundJob) -> Message | None:
        # A newer human submission supersedes an older request on the same thread.
        # Agent replies and historical unknown authors cannot supersede it.
        row = await session.scalar(
            select(Message)
            .where(
                Message.pin_id == bound.pin_id,
                Message.author_kind.is_(None),
                Message.author_id.is_not(None),
                Message.is_solution.is_(False),
            )
            .order_by(Message.sequence.desc())
            .limit(1)
        )
        if row is not None and (row.id, row.version, row.author_id) == (
            bound.message_id,
            bound.message_version,
            bound.author_id,
        ):
            return row
        return None

    async def _scope(self, session, bound, states):
        job = await self._job(session, bound)
        pin = await session.get(Pin, bound.pin_id)
        if (
            job is None
            or job.state not in states
            or pin is None
            or pin.project_id != bound.project_id
            or pin.suspended_by_anchor_id is not None
            or (
                job.state in {"running", "published"}
                and (pin.hermes_job_id != bound.id or pin.status != Status.IN_PROGRESS)
            )
        ):
            raise JobStale("The bound job or thread is no longer active")
        message = await self._message(session, bound)
        if message is None:
            raise JobStale("The bound comment is no longer current")
        return job, pin, message

    async def read_thread(self, bound: BoundJob) -> dict:
        events = []
        async with self._commit(events) as session:
            current = await lock_project_revision(session, bound.project_id)
            job, pin, owner = await self._scope(session, bound, ("starting", "running"))
            history = (
                await session.scalars(
                    select(Message)
                    .where(Message.pin_id == pin.id, Message.sequence <= owner.sequence)
                    .order_by(Message.sequence.desc())
                    .limit(13)
                )
            ).all()
            assert current is not None  # The scoped pin has a project FK.
            if job.state == "starting":
                if pin.status != Status.NOT_IN_PROGRESS or pin.hermes_job_id is not None:
                    raise JobStale("The thread is already being handled")
                await advance_project_revision(session, bound.project_id, current)
                job.state, job.started_at = "running", comment_time()
                pin.status, pin.hermes_job_id = Status.IN_PROGRESS, bound.id
                events.append(CommentEvent.comment("updated", bound.project_id, bound.pin_id))
            result = {
                "message": {"id": owner.id, "version": owner.version, "text": owner.text},
                "prior_messages": [
                    {
                        "text": item.text,
                        "author_kind": item.author_kind
                        or ("human" if item.author_id else "unknown"),
                    }
                    for item in reversed(history[1:])
                ],
                "pin_placement_hint": pin.scene_object_id,
            }
        return result

    async def read_scene(self, bound: BoundJob) -> tuple[dict, int]:
        async with self.sessions() as session:
            # SQLite does not automatically start a snapshot on SELECT.
            await session.execute(text("BEGIN"))
            await self._scope(session, bound, ("running",))
            revision = await session.scalar(
                select(ProjectRecord.revision).where(ProjectRecord.id == bound.project_id)
            )
            rows = (
                await session.execute(
                    select(
                        Placement,
                        Asset.name,
                        Asset.tags,
                        AssetFile.format,
                        AssetFile.size_bytes,
                        AssetFile.bbox,
                    )
                    .outerjoin(Asset, Asset.id == Placement.library_asset_id)
                    .outerjoin(
                        AssetFile,
                        (AssetFile.asset_id == Placement.library_asset_id)
                        & (AssetFile.id == Placement.library_asset_file_id),
                    )
                    .where(Placement.project_id == bound.project_id)
                    .order_by(Placement.sort_order)
                )
            ).all()
            graph = []
            for row, name, tags, file_format, size, bbox in rows:
                graph.append(
                    {
                        "id": row.id,
                        "name": row.name,
                        "parent_id": row.parent_id,
                        "kind": "skybox"
                        if row.is_skybox
                        else "light"
                        if row.light is not None
                        else "model",
                        "visible": row.visible,
                        "sort_order": row.sort_order,
                        "position": [row.position_x, row.position_y, row.position_z],
                        "quaternion": [
                            row.quaternion_x,
                            row.quaternion_y,
                            row.quaternion_z,
                            row.quaternion_w,
                        ],
                        "scale": [row.scale_x, row.scale_y, row.scale_z],
                        "primitive": json.loads(row.primitive)
                        if row.primitive is not None
                        else None,
                        "light": row.light,
                        "asset": None
                        if row.library_asset_id is None
                        else {
                            "id": row.library_asset_id,
                            "file_id": row.library_asset_file_id,
                            "name": name,
                            "tags": tags,
                            "format": file_format,
                            "size_bytes": size,
                            "bbox": bbox,
                        },
                    }
                )
        assert revision is not None
        return {"placements": graph}, revision

    async def _validate_operations(self, session, bound, data):
        # Use the same typed payload as a manual proposal, with a much narrower
        # allowlist. Validate live placement relationships without running writes.
        placements = {
            row.id: row
            for row in await session.scalars(
                select(Placement).where(Placement.project_id == bound.project_id)
            )
        }
        for op in data.operations:
            if not isinstance(
                op,
                (
                    SceneDiffUpdateModel,
                    SceneDiffUpdateLight,
                    SceneDiffDeleteModel,
                    SceneDiffDeleteLight,
                ),
            ):
                raise ToolRejected(
                    "Only model/light transforms, visibility and typed deletion are allowed"
                )
            row = placements.get(op.object_id)
            is_model = isinstance(op, (SceneDiffUpdateModel, SceneDiffDeleteModel))
            if row is None or row.is_skybox or (row.light is None) != is_model:
                raise ToolRejected(
                    "The target is not an existing placement of the required kind in this scene"
                )
            if isinstance(op, (SceneDiffDeleteModel, SceneDiffDeleteLight)):
                if any(child.parent_id == row.id for child in placements.values()):
                    raise ToolRejected("A parent cannot be deleted while it has surviving children")
                await require_unreferenced_placement(session, row.id)
                del placements[row.id]
            else:
                allowed = (
                    {"position", "quaternion", "scale", "visible"} if is_model else {"visible"}
                )
                if not is_model and row.light["type"] == "point":
                    allowed.add("position")
                if op.changes.keys() - allowed:
                    raise ToolRejected(
                        "Changes are outside the allowed transform/visibility fields"
                    )

    async def publish(self, bound: BoundJob, revision: int, arguments: dict) -> dict:
        try:
            args = ProposalArgs.model_validate(arguments)
            data = ReplaceCommentSceneDiff(revision=0, operations=args.operations)
        except ValidationError as error:
            raise ToolRejected("Invalid proposal operations or summary") from error

        async def confirm():
            state = await self.finish(bound, "saved", expected=expected, summary=args.summary)
            if state != "saved":
                raise ToolRejected("Exact post-commit proposal readback could not be confirmed")

        async with self._commit(confirm=confirm) as session:
            current = await lock_project_revision(session, bound.project_id)
            job, _, _ = await self._scope(session, bound, ("running",))
            if current != revision:
                raise JobStale("The scene revision changed after read_scene")
            try:
                await self._validate_operations(session, bound, data)
                expected = await self.proposals.replace_locked(session, bound.pin_id, data)
            except RevisionConflictError as error:
                raise JobStale("The thread already has a proposal") from error
            except ReferenceConflictError as error:
                raise ToolRejected("The placement cannot be changed by this proposal") from error
            # Durable marker in the SAME transaction as the proposed draft. Death
            # after this point can never requeue or repeat the write.
            job.state = "published"

        return expected.model_dump(mode="json")

    async def finish(
        self,
        bound: BoundJob,
        result: str,
        *,
        expected: CommentSceneDiff | None = None,
        summary: str = "",
    ) -> str | None:
        events = []
        async with self._commit(events) as session:
            current = await lock_project_revision(session, bound.project_id)
            job = await self._job(session, bound)
            if current is None or job is None or job.state not in ACTIVE:
                return None
            pin = await session.get(Pin, bound.pin_id)
            owns_progress = (
                pin is not None
                and pin.project_id == bound.project_id
                and pin.hermes_job_id == bound.id
            )
            active_pin = owns_progress and pin.suspended_by_anchor_id is None
            owner = await self._message(session, bound) if active_pin else None
            if job.state == "published":
                result = "ambiguous"
                if owner is not None and expected is not None and pin.status == Status.IN_PROGRESS:
                    # Independent DB transaction, exact draft, while holding the same
                    # writer lock that manual replacement and Apply take.
                    draft, _ = await self.proposals._read(session, bound.project_id, bound.pin_id)
                    if present(draft) == expected:
                        result = "saved"
            elif owner is None and owns_progress:
                result = "stale"
            job.state, job.finished_at = result, comment_time()
            if owns_progress:
                pin.hermes_job_id = None
                if pin.status == Status.IN_PROGRESS:
                    await advance_project_revision(session, bound.project_id, current)
                    pin.status = Status.DONE if result == "saved" else Status.NOT_IN_PROGRESS
                    if active_pin:
                        events.append(
                            CommentEvent.comment("updated", bound.project_id, bound.pin_id)
                        )
                    if owner is not None:
                        reply = append_reply(
                            session,
                            bound.pin_id,
                            f"Saved an unapplied proposal for review. {summary}"
                            if result == "saved"
                            else NOTES[result],
                            author_id=bound.author_id,
                            author_kind="local_agent",
                            is_solution=result == "saved",
                        )
                        events.append(
                            CommentEvent.message(
                                "created", bound.project_id, bound.pin_id, reply.id
                            )
                        )
        return result
