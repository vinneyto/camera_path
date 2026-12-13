"""The database owns job delivery; WebSockets only announce available work."""

import asyncio
import hashlib
import logging
import time
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Literal
from uuid import UUID, uuid4, uuid5

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import func, select, text

from camera_path.persistence.enums import JobStatus
from camera_path.persistence.inference_attempt import InferenceAttemptRecord as Attempt
from camera_path.persistence.records import JobRecord
from camera_path.services.job_pass_models import PassError, PassExecution, PassState
from camera_path.services.library_metadata import LibraryError

logger = logging.getLogger(__name__)
Command = Literal["generate_image", "generate_model"]
COMMAND_TYPES = {"generate_image": "image_generation", "generate_model": "generation"}
LEASE_SECONDS = 300
MAX_ATTEMPTS = 3


class Contract(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Registration(Contract):
    schema_version: Literal[1]
    capabilities: list[Command] = Field(max_length=2)
    pass_jobs: bool = False


class TransportStatus(Contract):
    connected: bool
    capabilities: list[Command]
    available_capabilities: list[Command]
    pass_jobs_connected: bool = False
    pass_jobs_capabilities: list[Command] = Field(default_factory=list)


class ClaimRequest(Contract):
    claim_id: UUID


class AttemptRequest(Contract):
    attempt_id: UUID


class Failure(Contract):
    code: str = Field(min_length=1, max_length=80, pattern=r"^[a-zA-Z0-9_.-]+$")
    message: str = Field(min_length=1, max_length=1000)


class FailureRequest(AttemptRequest):
    error: Failure


class Lease(Contract):
    lease_expires_at: datetime


class Claim(Lease):
    attempt_id: UUID
    command: Command
    input: dict


class PassJobClaim(Lease):
    type: Literal["pass_job"]
    attempt_id: UUID


@dataclass(frozen=True)
class WorkerAttempt:
    worker_id: str
    attempt_id: str


def pass_asset_id(attempt_id: str, pass_id: str) -> str:
    return str(uuid5(UUID(attempt_id), f"asset:{pass_id}"))


class Receipt(Contract):
    job_id: str
    status: Literal["succeeded", "failed"]
    asset_ids: list[str]
    attachment_id: str | None = None


class TerminalReplay(Exception):
    def __init__(self, result):
        self.result = result


def command_for(job) -> Command | None:
    if (job.execution or {}).get("transport") != "cli":
        return None
    return next((key for key, kind in COMMAND_TYPES.items() if kind == job.type), None)


class InferenceService:
    def __init__(self, jobs, *, lease_seconds=LEASE_SECONDS):
        self.jobs = jobs
        self.sessions = jobs.sessions
        self.lease_seconds = lease_seconds
        self.registrations: dict[str, frozenset[Command]] = {}
        self.pass_workers: set[str] = set()
        self.sockets: dict[str, object] = {}

    async def activate(self):
        # Adopt undispatched legacy jobs. An existing execution may have side effects.
        old_worker_job = (JobRecord.type == "generation") | (
            (JobRecord.type == "image_generation")
            & (JobRecord.execution["provider"].as_string() == "painter")
        )
        async with self.sessions.begin() as session:
            await session.execute(text("BEGIN IMMEDIATE"))
            jobs = await session.scalars(
                select(JobRecord).where(
                    old_worker_job,
                    JobRecord.execution["transport"].as_string().is_(None),
                    JobRecord.status.in_((JobStatus.QUEUED, JobStatus.RUNNING)),
                )
            )
            for job in jobs:
                job.execution = {**(job.execution or {}), "transport": "cli"}
                if job.status == JobStatus.RUNNING or not job.generation_dispatch_pending:
                    self.mark_failed(
                        job,
                        "inference_transport_migration",
                        "Old worker dispatch outcome is unknown; create a new job to retry.",
                    )
                job.generation_dispatch_pending = False

    def register(
        self, worker_id: str, capabilities: Iterable[Command], *, pass_jobs: bool = False
    ) -> None:
        self.registrations[worker_id] = frozenset(capabilities)
        if pass_jobs:
            self.pass_workers.add(worker_id)
        else:
            self.pass_workers.discard(worker_id)

    def attach(self, worker_id: str, connection: object) -> bool:
        if worker_id in self.sockets or worker_id not in self.registrations:
            return False
        self.sockets[worker_id] = connection
        return True

    def detach(self, worker_id: str, connection: object) -> None:
        if self.sockets.get(worker_id) is connection:
            del self.sockets[worker_id]

    def connected_capabilities(self) -> set[Command]:
        return set().union(*(self.registrations.get(k, ()) for k in self.sockets))

    async def status(self) -> TransportStatus:
        connected = {k: self.registrations.get(k, frozenset()) for k in self.sockets}
        async with self.sessions() as session:
            running = set(
                await session.scalars(
                    select(Attempt.worker_id).where(
                        Attempt.state == "active", Attempt.lease_expires_at > time.time()
                    )
                )
            )
        pass_workers = self.pass_workers.intersection(connected)
        return TransportStatus(
            connected=bool(connected),
            pass_jobs_connected=bool(pass_workers),
            pass_jobs_capabilities=sorted(
                set().union(*(connected[worker] for worker in pass_workers))
            ),
            capabilities=sorted(set().union(*connected.values())),
            available_capabilities=sorted(
                set().union(
                    *(
                        capabilities
                        for worker, capabilities in connected.items()
                        if worker not in running
                    )
                )
            ),
        )

    async def next_for(self, worker_id: str):
        kinds = [COMMAND_TYPES[cmd] for cmd in self.registrations.get(worker_id, ())]
        accepts_passes = worker_id in self.pass_workers
        if not kinds and not accepts_passes:
            return None
        eligible = JobRecord.type.in_(kinds) & (
            JobRecord.execution["transport"].as_string() == "cli"
        )
        if accepts_passes:
            eligible = eligible | JobRecord.definition.is_not(None)
        async with self.sessions() as session:
            busy = await session.scalar(
                select(Attempt.id).where(Attempt.worker_id == worker_id, Attempt.state == "active")
            )
            if busy:
                return None
            job = await session.scalar(
                select(JobRecord)
                .where(eligible, JobRecord.status == JobStatus.QUEUED)
                .order_by(JobRecord.created_at, JobRecord.id)
                .limit(1)
            )
        return (job.id, command_for(job)) if job else None

    def offer(self, job, attempt):
        expiry = datetime.fromtimestamp(attempt.lease_expires_at, UTC)
        if job.definition is not None:
            return PassJobClaim(type="pass_job", attempt_id=attempt.id, lease_expires_at=expiry)
        command = command_for(job)
        data = {"prompt": job.input["prompt"]} if "prompt" in job.input else {}
        if job.input.get("image_asset_id"):
            data["source_image"] = (
                f"/api/v1/inference/jobs/{job.id}/source-image?attempt_id={attempt.id}"
            )
        if command == "generate_image":
            data.update(
                {
                    k: job.execution[k]
                    for k in ("model", "revision", "seed", "width", "height", "steps")
                }
            )
        return Claim(
            attempt_id=attempt.id,
            command=command,
            input=data,
            lease_expires_at=expiry,
        )

    async def claim(self, worker_id: str, job_id: str, claim_id: str) -> Claim | PassJobClaim:
        async with self.sessions.begin() as session:
            await session.execute(text("BEGIN IMMEDIATE"))
            previous = await session.scalar(
                select(Attempt).where(Attempt.worker_id == worker_id, Attempt.claim_id == claim_id)
            )
            job = await session.get(JobRecord, job_id)
            if job is None or (job.definition is None and command_for(job) is None):
                raise LibraryError("inference_job_not_found", 404)
            if previous is not None:
                if previous.job_id != job_id or not self.active(previous, job):
                    raise LibraryError("inference_claim_conflict", 409)
                return self.offer(job, previous)
            eligible = (
                worker_id in self.pass_workers
                if job.definition is not None
                else command_for(job) in self.registrations.get(worker_id, ())
            )
            if worker_id not in self.sockets or not eligible:
                raise LibraryError("inference_worker_unavailable", 409)
            busy = await session.scalar(
                select(Attempt.id).where(Attempt.worker_id == worker_id, Attempt.state == "active")
            )
            if busy or job.status != JobStatus.QUEUED:
                raise LibraryError("inference_claim_conflict", 409)
            ordinal = 1 + (
                await session.scalar(
                    select(func.max(Attempt.ordinal)).where(Attempt.job_id == job_id)
                )
                or 0
            )
            attempt = Attempt(
                id=str(uuid4()),
                job_id=job_id,
                worker_id=worker_id,
                claim_id=claim_id,
                lease_expires_at=time.time() + self.lease_seconds,
                state="active",
                ordinal=ordinal,
            )
            session.add(attempt)
            job.status = JobStatus.RUNNING
            job.started_at = job.started_at or datetime.now(UTC)
            job.generation_dispatch_pending = False
            return self.offer(job, attempt)

    @staticmethod
    def active(attempt, job):
        return (
            attempt.state == "active"
            and attempt.lease_expires_at > time.time()
            and (
                job.status == JobStatus.RUNNING
                or (job.definition is not None and job.status == JobStatus.STOPPING)
            )
        )

    async def owned(self, session, worker_id, job_id, attempt_id):
        attempt = await session.get(Attempt, attempt_id, populate_existing=True)
        if attempt is None or attempt.worker_id != worker_id or attempt.job_id != job_id:
            raise LibraryError("inference_attempt_not_found", 404)
        job = await session.get(JobRecord, job_id, populate_existing=True)
        if job is None:
            raise LibraryError("inference_job_not_found", 404)
        return attempt, job

    async def require(
        self, session, worker_id, job_id, attempt_id, terminal_hash=None, *, allow_pass=False
    ):
        attempt, job = await self.owned(session, worker_id, job_id, attempt_id)
        if job.definition is not None and not allow_pass:
            raise LibraryError("job_requires_pass_completion", 409)
        if terminal_hash and attempt.terminal_hash == terminal_hash:
            raise TerminalReplay(attempt.terminal_result)
        if not self.active(attempt, job):
            raise LibraryError("inference_attempt_conflict", 409)
        return job

    async def pass_attempt(self, session, job, worker: WorkerAttempt | None, *, replay=False):
        """Fence pass writes with the same transaction that changes the job."""
        if worker is None:
            active = await self.active_attempt(session, job.id)
            if active is not None:
                raise LibraryError("job_has_active_worker", 409)
            return None
        attempt = await session.get(Attempt, worker.attempt_id)
        if attempt is None or attempt.job_id != job.id or attempt.worker_id != worker.worker_id:
            raise LibraryError("inference_attempt_not_found", 404)
        if self.active(attempt, job):
            return attempt
        if (
            replay
            and attempt.state in ("succeeded", "failed", "stopped")
            and attempt.state == job.status
            and attempt.ordinal
            == await session.scalar(
                select(func.max(Attempt.ordinal)).where(Attempt.job_id == job.id)
            )
        ):
            return None
        raise LibraryError("inference_attempt_conflict", 409)

    @staticmethod
    async def active_attempt(session, job_id):
        return await session.scalar(
            select(Attempt).where(Attempt.job_id == job_id, Attempt.state == "active")
        )

    async def renew(self, worker_id, job_id, attempt_id):
        async with self.sessions.begin() as session:
            await session.execute(text("BEGIN IMMEDIATE"))
            attempt, job = await self.owned(session, worker_id, job_id, attempt_id)
            if not self.active(attempt, job):
                raise LibraryError("inference_attempt_conflict", 409)
            attempt.lease_expires_at = time.time() + self.lease_seconds
            return Lease(lease_expires_at=datetime.fromtimestamp(attempt.lease_expires_at, UTC))

    @staticmethod
    def fingerprint(action, body):
        return hashlib.sha256(f"{action}:{body.model_dump_json()}".encode()).hexdigest()

    async def finalize(self, session, worker_id, job_id, attempt_id, fingerprint, receipt):
        # A fresh SELECT must not autoflush job status before comparing the active
        # attempt. The publisher already performed the active guard under this lock.
        with session.no_autoflush:
            attempt = await session.get(Attempt, attempt_id, populate_existing=True)
        if (
            attempt is None
            or attempt.worker_id != worker_id
            or attempt.job_id != job_id
            or attempt.state != "active"
            or attempt.lease_expires_at <= time.time()
        ):
            raise LibraryError("inference_attempt_conflict", 409)
        attempt.state = receipt["status"]
        attempt.terminal_hash = fingerprint
        attempt.terminal_result = receipt

    async def fail(self, worker_id, job_id, body):
        attempt_id = str(body.attempt_id)
        fingerprint = self.fingerprint("fail", body)
        try:
            async with self.sessions.begin() as session:
                await session.execute(text("BEGIN IMMEDIATE"))
                job = await self.require(session, worker_id, job_id, attempt_id, fingerprint)
                self.mark_failed(job, body.error.code, body.error.message)
                result = Receipt(job_id=job_id, status="failed", asset_ids=[]).model_dump()
                await self.finalize(session, worker_id, job_id, attempt_id, fingerprint, result)
                return result
        except TerminalReplay as replay:
            return replay.result

    @staticmethod
    def mark_failed(job, code, message):
        job.status = JobStatus.FAILED
        job.completed_at = datetime.now(UTC)
        job.generation_dispatch_pending = False
        job.error = {"code": code, "message": message}
        if job.execution:
            job.execution = {**job.execution, "phase": "failed"}

    async def expire(self):
        async with self.sessions() as session:
            found = await session.scalar(
                select(Attempt.id)
                .where(
                    Attempt.state == "active",
                    Attempt.lease_expires_at <= time.time(),
                )
                .limit(1)
            )
        if not found:
            return
        async with self.sessions.begin() as session:
            await session.execute(text("BEGIN IMMEDIATE"))
            attempts = await session.scalars(
                select(Attempt).where(
                    Attempt.state == "active",
                    Attempt.lease_expires_at <= time.time(),
                )
            )
            for attempt in attempts:
                attempt.state = "expired"
                job = await session.get(JobRecord, attempt.job_id)
                if job is None:
                    continue
                if job.definition is not None:
                    await self._expire_pass_job(session, job)
                    continue
                if job.status != JobStatus.RUNNING:
                    continue
                if attempt.ordinal >= MAX_ATTEMPTS:
                    self.mark_failed(
                        job,
                        "inference_attempts_exhausted",
                        "Worker lease expired on three attempts. Create a new job to retry.",
                    )
                else:
                    job.status = JobStatus.QUEUED

    async def _expire_pass_job(self, session, job):
        if job.status not in (JobStatus.RUNNING, JobStatus.STOPPING):
            return
        execution = PassExecution.model_validate(job.execution)
        pass_id = next(
            (key for key, run in execution.passes.items() if run.status == "running"), None
        )
        if pass_id is not None:
            execution.passes[pass_id] = PassState()
        if job.status == JobStatus.STOPPING:
            job.status = JobStatus.STOPPED
            job.completed_at = datetime.now(UTC)
        elif (
            await session.scalar(
                select(func.count())
                .select_from(Attempt)
                .where(Attempt.job_id == job.id, Attempt.state == "expired")
            )
            >= MAX_ATTEMPTS
        ):
            error = PassError(
                code="inference_attempts_exhausted",
                message="Worker lease expired on three attempts.",
            )
            job.status = JobStatus.FAILED
            job.completed_at = datetime.now(UTC)
            job.error = error.model_dump()
            if pass_id is not None:
                execution.passes[pass_id] = PassState(
                    status="failed", completed_at=job.completed_at, error=error
                )
        else:
            job.status = JobStatus.QUEUED
        job.execution = execution.model_dump(mode="json")

    async def run(self, artifacts):
        last_recovery = float("-inf")
        while True:
            try:
                await self.expire()
                if time.monotonic() - last_recovery >= 30:
                    await artifacts.recover()
                    last_recovery = time.monotonic()
            except Exception:
                logger.exception("CLI inference recovery will retry")
            await asyncio.sleep(1)
