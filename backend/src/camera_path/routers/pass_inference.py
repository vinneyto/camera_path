"""REST operations authorized by an active pass-job claim."""

from uuid import UUID

from fastapi import APIRouter, Request
from sqlalchemy import text

from camera_path.routers.inference import Worker
from camera_path.services.inference import AttemptRequest, WorkerAttempt
from camera_path.services.inference_artifacts import CompletionAsset, UploadRequest, UploadResponse
from camera_path.services.job_pass_models import (
    PASS_OUTPUTS,
    GaussianSplatAssetRef,
    ImageAssetRef,
    PassCompletion,
    PassFailure,
    PassId,
)
from camera_path.services.jobs import PassJob
from camera_path.services.library import IMAGE_FORMATS, LibraryAsset
from camera_path.services.library_metadata import LibraryError

router = APIRouter(prefix="/inference/jobs/{job_id}/passes/{pass_id}", tags=["Local inference"])


class WorkerPassCompletion(AttemptRequest, PassCompletion):
    pass


class WorkerPassFailure(AttemptRequest, PassFailure):
    pass


class PassPublication(AttemptRequest, CompletionAsset):
    pass


async def publication_formats(request, session, job_id, pass_id, owner):
    definition = await request.app.state.pass_job_service.working_pass(
        session, job_id, pass_id, owner
    )
    output_types = {output.schema for output in PASS_OUTPUTS[type(definition)].values()}
    if ImageAssetRef in output_types:
        return IMAGE_FORMATS
    if GaussianSplatAssetRef in output_types:
        return {"ply", "sog"}
    raise LibraryError("job_pass_has_no_library_output", 409)


@router.post("/start", operation_id="startInferencePass")
async def start(
    job_id: UUID, pass_id: PassId, data: AttemptRequest, request: Request, worker: Worker
) -> PassJob:
    """Start the next pass of a job held by this worker."""
    return await request.app.state.pass_job_service.start_pass(
        job_id, pass_id, request, WorkerAttempt(worker, str(data.attempt_id))
    )


@router.post("/uploads", operation_id="reserveInferencePassUploads")
async def uploads(
    job_id: UUID, pass_id: PassId, data: UploadRequest, request: Request, worker: Worker
) -> UploadResponse:
    """Reserve staged upload destinations for the running pass's declared asset type."""
    owner = WorkerAttempt(worker, data.attempt_id)
    service = request.app.state.inference_artifacts
    async with service.sessions.begin() as session:
        await session.execute(text("BEGIN IMMEDIATE"))
        allowed = await publication_formats(request, session, job_id, pass_id, owner)
        return await service.reserve(
            session, str(job_id), data, request, pass_id=pass_id, allowed=allowed
        )


@router.post("/publish", operation_id="publishInferencePassAsset")
async def publish(
    job_id: UUID, pass_id: PassId, data: PassPublication, request: Request, worker: Worker
) -> LibraryAsset:
    """Validate staged files and publish their library asset before completing the pass."""
    owner = WorkerAttempt(worker, str(data.attempt_id))

    async def guard(session):
        return await publication_formats(request, session, job_id, pass_id, owner)

    return await request.app.state.inference_artifacts.publish_pass(
        str(job_id), pass_id, owner.attempt_id, data, request, guard
    )


@router.post("/complete", operation_id="completeInferencePass")
async def complete(
    job_id: UUID, pass_id: PassId, data: WorkerPassCompletion, request: Request, worker: Worker
) -> PassJob:
    """Bind the asset published by this attempt to the pass's named output."""
    return await request.app.state.pass_job_service.complete(
        job_id,
        pass_id,
        PassCompletion(outputs=data.outputs),
        request,
        WorkerAttempt(worker, str(data.attempt_id)),
    )


@router.post("/fail", operation_id="failInferencePass")
async def fail(
    job_id: UUID, pass_id: PassId, data: WorkerPassFailure, request: Request, worker: Worker
) -> PassJob:
    """Fail the running pass and preserve previously completed outputs."""
    return await request.app.state.pass_job_service.fail(
        job_id, pass_id, data.error, request, WorkerAttempt(worker, str(data.attempt_id))
    )
