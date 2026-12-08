from uuid import uuid4

import pytest
from sqlalchemy import update

from camera_path.api import create_app
from camera_path.config import Settings
from camera_path.persistence.enums import JobStatus
from camera_path.persistence.inference_attempt import InferenceAttemptRecord
from camera_path.persistence.records import JobRecord
from camera_path.services.inference import AttemptRequest, FailureRequest, WorkerAttempt
from camera_path.services.job_pass_models import LibraryAssetRef, PassJobCreate
from camera_path.services.jobs import JobCreate
from camera_path.services.library_metadata import LibraryError
from camera_path.services.pass_jobs import PassJobService


@pytest.fixture
async def cli_jobs(tmp_path):
    app = create_app(
        Settings(
            _env_file=None,
            database_url=f"sqlite+aiosqlite:///{tmp_path / 'db.sqlite3'}",
            library_directory=tmp_path / "assets",
        )
    )
    await app.state.project_repository.initialize()
    try:
        yield app.state.inference
    finally:
        await app.state.project_repository.close()


async def test_startup_adopts_only_undispatched_legacy_inference_jobs(cli_jobs):
    inference = cli_jobs
    worker = str(uuid4())
    inference.register(worker, ["generate_model"])
    assert inference.attach(worker, object())

    old_jobs = []
    for pending, status in (
        (True, JobStatus.QUEUED),
        (False, JobStatus.QUEUED),
        (False, JobStatus.RUNNING),
    ):
        job = await inference.jobs.create(
            JobCreate(type="generation", start=True, input={"prompt": "A chair"})
        )
        old_jobs.append(job.id)
        async with inference.sessions.begin() as session:
            record = await session.get(JobRecord, job.id)
            record.execution = None
            record.generation_dispatch_pending = pending
            record.status = status

    await inference.activate()
    await inference.activate()

    assert await inference.next_for(worker) == (old_jobs[0], "generate_model")
    for job_id in old_jobs[1:]:
        job = await inference.jobs.get(job_id)
        assert job.status == JobStatus.FAILED
        assert job.error.code == "inference_transport_migration"


async def test_expired_attempt_fenced_and_job_stops_after_three_claims(cli_jobs):
    service = cli_jobs
    workers = [str(uuid4()), str(uuid4())]
    for worker in workers:
        service.register(worker, ["generate_model"])
        assert service.attach(worker, object())
    job = await service.jobs.create(
        JobCreate(
            type="generation",
            input={"prompt": "A small chair"},
            start=True,
        )
    )
    consecutive = await service.jobs.create(
        JobCreate(
            type="generation",
            input={"prompt": "Second job"},
            start=True,
        )
    )
    for ordinal in range(3):
        winner, loser = workers[ordinal % 2], workers[1 - ordinal % 2]
        assert await service.next_for(winner) == (job.id, "generate_model")
        claim_id = str(uuid4())
        attempt = await service.claim(winner, job.id, claim_id)
        assert await service.claim(winner, job.id, claim_id) == attempt
        with pytest.raises(LibraryError) as conflict:
            await service.claim(loser, job.id, str(uuid4()))
        assert conflict.value.status == 409
        with pytest.raises(LibraryError) as busy:
            await service.claim(winner, consecutive.id, str(uuid4()))
        assert busy.value.status == 409
        attempt_id = str(attempt.attempt_id)
        async with service.sessions.begin() as session:
            await session.execute(
                update(InferenceAttemptRecord)
                .where(InferenceAttemptRecord.id == attempt_id)
                .values(lease_expires_at=0)
            )
        await service.expire()
        with pytest.raises(LibraryError) as stale:
            await service.renew(winner, job.id, attempt_id)
        assert stale.value.status == 409
        with pytest.raises(LibraryError) as late_result:
            await service.fail(
                winner,
                job.id,
                FailureRequest(
                    **AttemptRequest(attempt_id=attempt.attempt_id).model_dump(),
                    error={"code": "too_late", "message": "This worker lost the lease"},
                ),
            )
        assert late_result.value.status == 409
    failed = await service.jobs.get(job.id)
    assert failed.status == "failed" and failed.error.code == "inference_attempts_exhausted"
    assert await service.next_for(workers[0]) == (consecutive.id, "generate_model")


async def test_expired_pass_attempt_preserves_outputs_and_observes_stop(cli_jobs):
    from uuid import UUID

    inference = cli_jobs
    service = PassJobService(inference.jobs, inference)
    worker_id = str(uuid4())
    inference.register(worker_id, [], pass_jobs=True)
    assert inference.attach(worker_id, object())
    draft = await service.create(
        PassJobCreate.model_validate(
            {
                "definition": {
                    "passes": [
                        {"id": "image", "type": "generate_image", "input": {"prompt": "Chair"}},
                        {
                            "id": "model",
                            "type": "generate_3dgs",
                            "input": {"image": {"$ref": "image.image"}},
                        },
                    ]
                }
            }
        ),
        None,
    )
    job_id = UUID(draft.id)
    await service.start(job_id, None, allow_destructive=False)
    binding = {"image": [LibraryAssetRef(asset_id=uuid4())]}
    async with inference.sessions.begin() as session:
        job = await service.lock(session, job_id)
        job.execution.passes["image"].status = "succeeded"
        job.execution.asset_bindings["image"] = binding
        job.save()

    async def claim_and_start():
        claim = await inference.claim(worker_id, draft.id, str(uuid4()))
        owner = WorkerAttempt(worker_id, str(claim.attempt_id))
        await service.start_pass(job_id, "model", None, owner)
        return owner

    async def expire(owner):
        async with inference.sessions.begin() as session:
            await session.execute(
                update(InferenceAttemptRecord)
                .where(InferenceAttemptRecord.id == owner.attempt_id)
                .values(lease_expires_at=0)
            )
        await inference.expire()

    lost = await claim_and_start()
    await expire(lost)
    queued = await inference.jobs.get_pass_job(draft.id, None)
    assert queued.status == "queued"
    assert queued.execution.passes["model"].status == "pending"
    assert queued.execution.asset_bindings == {"image": binding}
    with pytest.raises(LibraryError, match="inference_attempt_conflict"):
        await service.start_pass(job_id, "model", None, lost)

    worker = await claim_and_start()
    assert (await service.stop(job_id, None)).status == "stopping"
    await expire(worker)
    stopped = await inference.jobs.get_pass_job(draft.id, None)
    assert stopped.status == "stopped"
    assert stopped.execution.passes["model"].status == "pending"
    assert stopped.execution.asset_bindings == {"image": binding}

    await service.start(job_id, None, allow_destructive=False)
    restarted = await claim_and_start()
    await expire(restarted)
    failed = await inference.jobs.get_pass_job(draft.id, None)
    assert failed.status == "failed"
    assert failed.execution.passes["model"].error.code == "inference_attempts_exhausted"
    assert failed.execution.asset_bindings == {"image": binding}
