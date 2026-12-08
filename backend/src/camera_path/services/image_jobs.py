"""Recover and run persisted OpenAI image jobs."""

import asyncio
import logging
import time
from contextlib import suppress
from datetime import UTC, datetime
from uuid import uuid4

from sqlalchemy import func, select, text

from camera_path.persistence.enums import JobStatus
from camera_path.persistence.records import JobRecord
from camera_path.services.job_images import ACTIVE, JobImages

logger = logging.getLogger(__name__)
LEASE_SECONDS = 90


class ImageJobs:
    def __init__(self, jobs, generate):
        self.jobs, self.generate = jobs, generate
        self.sessions = jobs.sessions
        self.images = JobImages(jobs)

    async def fail(self, job_id, code, message):
        async with self.sessions.begin() as session:
            await session.execute(text("BEGIN IMMEDIATE"))
            job = await session.get(JobRecord, job_id)
            if job is not None and job.type == "image_generation" and job.status in ACTIVE:
                job.status = JobStatus.FAILED
                job.error = {"code": code, "message": message[:1000]}
                job.completed_at = datetime.now(UTC)
                job.generation_dispatch_pending = False
                job.execution = {**(job.execution or {}), "phase": "failed"}

    async def _patch(self, job_id, owner, *, phase=None, release=False):
        async with self.sessions.begin() as session:
            await session.execute(text("BEGIN IMMEDIATE"))
            job = await session.get(JobRecord, job_id)
            if job is None or (job.execution or {}).get("lease_owner") != owner:
                raise ValueError("Image job lease was lost")
            patch = {"lease_until": 0 if release else time.time() + LEASE_SECONDS}
            if release:
                patch["lease_owner"] = None
            if phase is not None:
                patch["phase"] = phase
            job.execution = {**job.execution, **patch}

    async def _pulse(self, job_id, owner):
        while True:
            await asyncio.sleep(15)
            await self._patch(job_id, owner)

    async def process(self, job_id):
        owner = str(uuid4())
        async with self.sessions.begin() as session:
            await session.execute(text("BEGIN IMMEDIATE"))
            job = await session.get(JobRecord, job_id)
            if (
                job is None
                or job.type != "image_generation"
                or job.status not in ACTIVE
                or (job.execution or {}).get("provider") != "openai"
                or job.execution.get("lease_until", 0) > time.time()
            ):
                return
            previous_phase = job.execution.get("phase")
            job.execution = {
                **job.execution,
                "lease_owner": owner,
                "lease_until": time.time() + LEASE_SECONDS,
            }
            job.status = JobStatus.RUNNING
            job.started_at = job.started_at or datetime.now(UTC)
            job.generation_dispatch_pending = False
            parameters = {**job.execution, **job.input}
        pulse = asyncio.create_task(self._pulse(job_id, owner))
        try:
            raw = await self.images.saved(job_id)
            if raw is None:
                if previous_phase == "request_sent":
                    raise ValueError(
                        "Image request was interrupted; its outcome is unknown. "
                        "Create a new job to retry."
                    )
                source = (
                    await self.jobs.image_content(job_id, source=True)
                    if parameters.get("image_asset_id")
                    else None
                )
                if self.generate is None:
                    raise ValueError("OpenAI image generation is not configured")
                await self._patch(job_id, owner, phase="request_sent")
                raw = await self.generate(parameters, source)
            await self.images.complete(job_id, raw)
        except asyncio.CancelledError:
            raise
        except Exception as error:
            logger.warning("Image job %s failed: %s", job_id, type(error).__name__)
            message = str(error) if isinstance(error, ValueError) else "Image generation failed"
            await self.fail(job_id, "image_generation_failed", message)
        finally:
            pulse.cancel()
            with suppress(asyncio.CancelledError):
                await pulse
            await self._patch(job_id, owner, release=True)

    async def run(self):
        active = {}
        try:
            while True:
                for job_id, task in list(active.items()):
                    if task.done():
                        if task.exception():
                            logger.error("Image job runner failed: %s", task.exception())
                        del active[job_id]
                try:
                    async with self.sessions() as session:
                        ids = await session.scalars(
                            select(JobRecord.id)
                            .where(
                                JobRecord.type == "image_generation",
                                JobRecord.status.in_(ACTIVE),
                                JobRecord.execution["provider"].as_string() == "openai",
                                func.coalesce(JobRecord.execution["lease_until"].as_float(), 0)
                                < time.time(),
                            )
                            .order_by(JobRecord.created_at, JobRecord.id)
                            .limit(4)
                        )
                        for job_id in ids:
                            if job_id not in active and len(active) < 4:
                                active[job_id] = asyncio.create_task(self.process(job_id))
                except Exception:
                    logger.warning("Image job polling will retry", exc_info=True)
                await asyncio.sleep(0.5)
        finally:
            for task in active.values():
                task.cancel()
            await asyncio.gather(*active.values(), return_exceptions=True)
