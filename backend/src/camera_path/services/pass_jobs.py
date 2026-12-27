"""Persist pass definitions and apply explicit execution updates from REST clients."""

import hashlib
import json
from dataclasses import dataclass
from datetime import UTC, datetime
from uuid import UUID, uuid4

from fastapi import Request
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.persistence.comment_annotations import is_comment_annotation
from camera_path.persistence.enums import ChatRole, JobStatus, LibraryAssetStatus
from camera_path.persistence.records import (
    ChatJobRecord,
    ChatMessageRecord,
    JobRecord,
    LibraryAssetFileRecord,
    LibraryAssetRecord,
    ProjectRecord,
    SceneObjectRecord,
)
from camera_path.services.anchor_replacement import replace_anchor
from camera_path.services.api_keys import require_destructive_permission
from camera_path.services.inference import InferenceService, WorkerAttempt, pass_asset_id
from camera_path.services.job_pass_models import (
    PASS_OUTPUTS,
    REFERENCE_INPUTS,
    GaussianSplatAssetRef,
    ImageAssetRef,
    JobDefinition,
    LibraryAssetRef,
    PassCompletion,
    PassError,
    PassExecution,
    PassJobCreate,
    PassOutputRef,
    PassState,
    ReplaceAnchorPass,
    SceneObjectRef,
)
from camera_path.services.jobs import JobService, PassJob
from camera_path.services.library import IMAGE_FORMATS
from camera_path.services.library_metadata import LibraryError
from camera_path.services.revisions import check_project_revision


def invalid(path: list, message: str, code: str = "value_error") -> LibraryError:
    return LibraryError(
        "validation_error",
        422,
        [{"location": ["body", *path], "message": message, "type": code}],
    )


@dataclass
class StoredPassJob:
    row: JobRecord
    definition: JobDefinition
    execution: PassExecution

    def save(self) -> None:
        self.row.execution = self.execution.model_dump(mode="json")


class PassJobService:
    def __init__(self, jobs: JobService, inference: InferenceService):
        self.jobs = jobs
        self.sessions = jobs.sessions
        self.inference = inference

    async def create(
        self,
        data: PassJobCreate,
        request: Request,
        *,
        chat_origin: tuple[str, str] | None = None,
        expected_project_revision: int | None = None,
        start: bool = False,
        allow_destructive: bool = True,
    ) -> PassJob:
        if start and any(isinstance(item, ReplaceAnchorPass) for item in data.definition.passes):
            require_destructive_permission(allow_destructive)
        definition = data.definition.model_dump(mode="json", by_alias=True, exclude_none=True)
        key = (
            hashlib.sha256(
                json.dumps([chat_origin, data.name, definition, start], sort_keys=True).encode()
            ).hexdigest()
            if chat_origin is not None
            else None
        )
        async with self.sessions.begin() as session:
            await session.execute(text("BEGIN IMMEDIATE"))
            if chat_origin is not None and expected_project_revision is not None:
                await check_project_revision(session, chat_origin[0], expected_project_revision)
            job_id = (
                await session.scalar(select(JobRecord.id).where(JobRecord.request_key == key))
                if key is not None
                else None
            )
            if job_id is None:
                await self._validate_definition(session, data.definition, ["definition", "passes"])
                if start and not data.definition.passes:
                    raise invalid(
                        ["definition", "passes"], "Add at least one pass before starting."
                    )
                row = self.add_draft(session, str(uuid4()), data.definition, name=data.name)
                row.request_key = key
                if start:
                    row.status = JobStatus.QUEUED
                job_id = row.id
                if chat_origin is not None:
                    project_id, message_id = chat_origin
                    message = await session.get(ChatMessageRecord, message_id)
                    if (
                        message is None
                        or message.project_id != project_id
                        or message.role != ChatRole.USER
                    ):
                        raise LibraryError("chat_message_not_found", 404)
                    await session.flush()
                    session.add(ChatJobRecord(job_id=job_id, message_id=message_id))
        return await self.jobs.get_pass_job(job_id, request)

    @classmethod
    def add_draft(
        cls,
        session: AsyncSession,
        job_id: str,
        definition: JobDefinition,
        *,
        name: str | None = None,
    ) -> JobRecord:
        """Store a validated definition in the caller's transaction, without admission."""
        row = JobRecord(
            id=job_id,
            name=name,
            definition=definition.model_dump(mode="json", by_alias=True, exclude_none=True),
            status=JobStatus.DRAFT,
            created_at=datetime.now(UTC),
        )
        StoredPassJob(row, definition, cls._initial_execution(definition)).save()
        session.add(row)
        return row

    async def replace(self, job_id: UUID, definition: JobDefinition, request: Request) -> PassJob:
        async with self.sessions.begin() as session:
            job = await self.lock(session, job_id)
            await self.apply_definition(session, job, definition)
        return await self.jobs.get_pass_job(str(job_id), request)

    async def apply_definition(
        self, session: AsyncSession, job: StoredPassJob, definition: JobDefinition
    ) -> None:
        if job.row.status != JobStatus.DRAFT:
            raise LibraryError("job_definition_locked", 409)
        await self._validate_definition(session, definition, ["passes"])
        job.row.definition = definition.model_dump(mode="json", by_alias=True, exclude_none=True)
        job.execution = self._initial_execution(definition)
        job.save()

    async def start(
        self,
        job_id: UUID,
        request: Request,
        *,
        allow_destructive: bool,
        project_revision: tuple[str, int] | None = None,
    ) -> PassJob:
        async with self.sessions.begin() as session:
            job = await self.lock(session, job_id)
            if project_revision is not None:
                await check_project_revision(session, *project_revision)
            if job.row.status in (JobStatus.DRAFT, JobStatus.STOPPED):
                if not job.definition.passes:
                    raise invalid(
                        ["definition", "passes"], "Add at least one pass before starting."
                    )
                completed = {
                    pass_id
                    for pass_id, state in job.execution.passes.items()
                    if state.status == "succeeded"
                }
                if any(
                    isinstance(item, ReplaceAnchorPass) and item.id not in completed
                    for item in job.definition.passes
                ):
                    require_destructive_permission(allow_destructive)
                if all(item.id in completed for item in job.definition.passes):
                    raise LibraryError("job_not_startable", 409)
                await self._validate_definition(
                    session, job.definition, ["definition", "passes"], skip=completed
                )
                job.row.status = JobStatus.QUEUED
                job.row.completed_at = None
            elif job.row.status not in (JobStatus.QUEUED, JobStatus.RUNNING):
                raise LibraryError("job_not_startable", 409)
        return await self.jobs.get_pass_job(str(job_id), request)

    async def stop(self, job_id: UUID, request: Request) -> PassJob:
        async with self.sessions.begin() as session:
            job = await self.lock(session, job_id)
            if job.row.status in (JobStatus.QUEUED, JobStatus.RUNNING):
                if any(
                    job.execution.passes[item.id].status == "running"
                    for item in job.definition.passes
                ):
                    job.row.status = JobStatus.STOPPING
                else:
                    self._finish(job.row, JobStatus.STOPPED)
                    if attempt := await self.inference.active_attempt(session, job.row.id):
                        attempt.state = "stopped"
            elif job.row.status not in (JobStatus.STOPPING, JobStatus.STOPPED):
                raise LibraryError("job_not_stoppable", 409)
        return await self.jobs.get_pass_job(str(job_id), request)

    async def start_pass(
        self, job_id: UUID, pass_id: str, request: Request, worker: WorkerAttempt | None = None
    ) -> PassJob:
        async with self.sessions.begin() as session:
            job = await self.lock(session, job_id)
            _, state = self._pass(job, pass_id)
            await self.inference.pass_attempt(session, job.row, worker)
            if state.status != "running":
                if job.row.status not in (JobStatus.QUEUED, JobStatus.RUNNING):
                    raise LibraryError("job_not_running", 409)
                next_pass = next(
                    (
                        p
                        for p in job.definition.passes
                        if job.execution.passes[p.id].status != "succeeded"
                    ),
                    None,
                )
                if state.status != "pending" or next_pass is None or next_pass.id != pass_id:
                    raise LibraryError("job_pass_not_ready", 409)
                state.status = "running"
                state.started_at = datetime.now(UTC)
                job.row.status = JobStatus.RUNNING
                if job.row.started_at is None:
                    job.row.started_at = state.started_at
                job.save()
        return await self.jobs.get_pass_job(str(job_id), request)

    async def complete(
        self,
        job_id: UUID,
        pass_id: str,
        data: PassCompletion,
        request: Request,
        worker: WorkerAttempt | None = None,
    ) -> PassJob:
        async with self.sessions.begin() as session:
            job = await self.lock(session, job_id)
            definition, state = self._pass(job, pass_id)
            attempt = await self.inference.pass_attempt(
                session, job.row, worker, replay=state.status == "succeeded"
            )
            assets = {key: value for key, value in data.outputs.items() if isinstance(value, list)}
            other = {
                key: value
                for key, value in data.outputs.items()
                if isinstance(value, SceneObjectRef)
            }
            if state.status == "succeeded":
                if (
                    assets != job.execution.asset_bindings.get(pass_id, {})
                    or other != state.outputs
                ):
                    raise LibraryError("job_pass_output_conflict", 409)
            elif state.status == "running":
                if worker is not None:
                    if isinstance(definition, ReplaceAnchorPass):
                        raise LibraryError("job_pass_requires_anchor_replacement", 409)
                    expected = pass_asset_id(worker.attempt_id, pass_id)
                    if any(
                        str(asset.asset_id) != expected
                        for values in assets.values()
                        for asset in values
                    ):
                        raise LibraryError("job_pass_asset_not_published_by_attempt", 409)
                await self._validate_outputs(session, definition, data)
                if assets:
                    job.execution.asset_bindings[pass_id] = assets
                state.outputs = other
                self._succeed(job, state, attempt)
            else:
                raise LibraryError("job_pass_not_running", 409)
        return await self.jobs.get_pass_job(str(job_id), request)

    async def fail(
        self,
        job_id: UUID,
        pass_id: str,
        error: PassError,
        request: Request,
        worker: WorkerAttempt | None = None,
    ) -> PassJob:
        async with self.sessions.begin() as session:
            job = await self.lock(session, job_id)
            _, state = self._pass(job, pass_id)
            attempt = await self.inference.pass_attempt(
                session, job.row, worker, replay=state.status == "failed" and state.error == error
            )
            if state.status == "running":
                state.status = "failed"
                state.completed_at = datetime.now(UTC)
                state.error = error
                job.row.error = error.model_dump()
                self._finish(job.row, JobStatus.FAILED)
                if attempt is not None:
                    attempt.state = "failed"
                job.save()
            elif state.status != "failed" or state.error != error:
                raise LibraryError("job_pass_not_running", 409)
        return await self.jobs.get_pass_job(str(job_id), request)

    async def working_pass(self, session, job_id, pass_id, worker):
        job = await self._load(session, job_id)
        definition, state = self._pass(job, pass_id)
        await self.inference.pass_attempt(session, job.row, worker)
        if state.status != "running":
            raise LibraryError("job_pass_not_running", 409)
        return definition

    async def _anchor_pass(self, session, job, pass_id, worker):
        definition, state = self._pass(job, pass_id)
        attempt = await self.inference.pass_attempt(
            session, job.row, worker, replay=state.status == "succeeded"
        )
        if not isinstance(definition, ReplaceAnchorPass):
            raise LibraryError("job_pass_has_no_anchor_replacement", 409)
        return definition.input, state, attempt

    async def anchor_pass_project(self, job_id, pass_id, worker) -> str:
        async with self.sessions() as session:
            job = await self._load(session, job_id)
            target, _, _ = await self._anchor_pass(session, job, pass_id, worker)
            return str(target.project_id)

    async def replace_pass_anchor(self, job_id, pass_id, worker, revision, request):
        async with self.sessions.begin() as session:
            job = await self.lock(session, job_id)
            target, state, attempt = await self._anchor_pass(session, job, pass_id, worker)
            if state.status == "running":
                asset_ref = target.asset
                if isinstance(asset_ref, PassOutputRef):
                    source, output = asset_ref.ref.split(".")
                    (asset_ref,) = job.execution.asset_bindings[source][output]
                await self._validate_asset(session, asset_ref, GaussianSplatAssetRef, ["asset"])
                asset = await session.get(LibraryAssetRecord, str(asset_ref.asset_id))
                try:
                    record = await replace_anchor(
                        session,
                        str(target.project_id),
                        str(target.anchor_id),
                        asset,
                        expected=revision,
                        file_id=asset_ref.file_id,
                    )
                except (KeyError, ValueError) as error:
                    raise invalid(["anchor_id"], str(error)) from error
                state.outputs = {"scene_object": SceneObjectRef(scene_object_id=record.id)}
                self._succeed(job, state, attempt)
            elif state.status != "succeeded":
                raise LibraryError("job_pass_not_running", 409)
        return await self.jobs.get_pass_job(str(job_id), request)

    @staticmethod
    def _initial_execution(definition: JobDefinition) -> PassExecution:
        return PassExecution(passes={p.id: PassState() for p in definition.passes})

    @staticmethod
    async def lock(session: AsyncSession, job_id: UUID) -> StoredPassJob:
        await session.execute(text("BEGIN IMMEDIATE"))
        return await PassJobService._load(session, job_id)

    @staticmethod
    async def _load(session: AsyncSession, job_id: UUID) -> StoredPassJob:
        row = await session.get(JobRecord, str(job_id))
        if row is None:
            raise LibraryError("job_not_found", 404)
        if row.definition is None:
            raise LibraryError("job_has_no_passes", 409)
        return StoredPassJob(
            row,
            JobDefinition.model_validate(row.definition),
            PassExecution.model_validate(row.execution),
        )

    @staticmethod
    def _pass(job: StoredPassJob, pass_id: str):
        definition = next((p for p in job.definition.passes if p.id == pass_id), None)
        if definition is None:
            raise LibraryError("job_pass_not_found", 404)
        return definition, job.execution.passes[pass_id]

    @staticmethod
    def _finish(row: JobRecord, status: JobStatus) -> None:
        row.status = status
        row.completed_at = datetime.now(UTC)

    def _succeed(self, job, state, attempt):
        state.status = "succeeded"
        state.completed_at = datetime.now(UTC)
        if all(
            job.execution.passes[item.id].status == "succeeded" for item in job.definition.passes
        ):
            self._finish(job.row, JobStatus.SUCCEEDED)
        elif job.row.status == JobStatus.STOPPING:
            self._finish(job.row, JobStatus.STOPPED)
        if attempt is not None and job.row.status in (JobStatus.SUCCEEDED, JobStatus.STOPPED):
            attempt.state = job.row.status.value
        job.save()

    async def _validate_definition(
        self,
        session: AsyncSession,
        definition: JobDefinition,
        path: list,
        *,
        skip: set[str] | frozenset[str] = frozenset(),
    ) -> None:
        if (
            definition.project_id
            and await session.get(ProjectRecord, str(definition.project_id)) is None
        ):
            raise invalid([*path[:-1], "project_id"], "Project does not exist.")
        earlier = {}
        for index, item in enumerate(definition.passes):
            if item.id in earlier:
                raise invalid([*path, index, "id"], f"Duplicate pass ID: {item.id}.")
            for name, expected in REFERENCE_INPUTS.get(type(item), {}).items():
                value = getattr(item.input, name, None)
                location = [*path, index, "input", name]
                if isinstance(value, PassOutputRef):
                    source, output = value.ref.split(".")
                    if source not in earlier:
                        raise invalid(
                            [*location, "$ref"], "Reference must point to an earlier pass."
                        )
                    actual = earlier[source].get(output)
                    if actual is None:
                        raise invalid([*location, "$ref"], f"Unknown pass output: {value.ref}.")
                    if actual != expected:
                        raise invalid(
                            [*location, "$ref"],
                            f"Expected {expected.schema.__name__}, got {actual.schema.__name__}.",
                            "incompatible_pass_output",
                        )
                elif value is not None and item.id not in skip:
                    await self._validate_asset(session, value, expected.schema, location)
            earlier[item.id] = PASS_OUTPUTS[type(item)]

    async def _validate_outputs(
        self, session: AsyncSession, definition, data: PassCompletion
    ) -> None:
        declared = PASS_OUTPUTS[type(definition)]
        for name in data.outputs.keys() - declared.keys():
            raise invalid(["outputs", name], "Unknown output.")
        for name, output in declared.items():
            path = ["outputs", name]
            value = data.outputs.get(name)
            if output.schema is SceneObjectRef:
                if not isinstance(value, SceneObjectRef):
                    raise invalid(path, "Expected a scene object output.")
                record = await session.get(SceneObjectRecord, str(value.scene_object_id))
                if record is None or record.project_id != str(definition.input.project_id):
                    raise invalid(path, "Scene object is missing from the target project.")
            else:
                if not isinstance(value, list) or (not output.multiple and len(value) != 1):
                    raise invalid(
                        path,
                        "Expected an asset list." if output.multiple else "Expected one asset.",
                    )
                for index, asset in enumerate(value):
                    await self._validate_asset(session, asset, output.schema, [*path, index])

    @staticmethod
    async def _validate_asset(
        session: AsyncSession, asset: LibraryAssetRef, schema: type, path: list
    ) -> None:
        row = await session.get(LibraryAssetRecord, str(asset.asset_id))
        formats = IMAGE_FORMATS if schema is ImageAssetRef else {"ply", "sog"}
        if (
            row is None
            or is_comment_annotation(row.object_key)
            or row.status != LibraryAssetStatus.READY
            or row.format not in formats
        ):
            kind = "image" if schema is ImageAssetRef else "Gaussian splat"
            raise invalid([*path, "asset_id"], f"Expected a ready {kind} library asset.")
        if asset.file_id is not None:
            file = await session.get(LibraryAssetFileRecord, (row.id, asset.file_id))
            if file is None or file.format not in formats:
                raise invalid(
                    [*path, "file_id"], "File must belong to the asset and match its format."
                )
