import asyncio
import json
from uuid import UUID

from fastapi import APIRouter, Depends, Request, Response
from fastapi.responses import StreamingResponse

from camera_path.models import ErrorResponse
from camera_path.persistence.enums import JobStatus
from camera_path.routers.auth import (
    AuthenticatedRoute,
    AuthServiceDep,
    Credentials,
    authenticated,
    require_editor,
)
from camera_path.services.api_keys import API_KEY_PREFIX
from camera_path.services.job_chat import JobChat, JobChatMessage
from camera_path.services.job_pass_models import (
    JOB_DEFINITION_EXAMPLE,
    JobDefinition,
    PassCompletion,
    PassFailure,
    PassJobCreate,
)
from camera_path.services.jobs import Job, JobCreate, JobSummary, PassJob

router = APIRouter(prefix="/jobs", tags=["Jobs"], route_class=AuthenticatedRoute)

JOB_AUTHOR_ERRORS = {401: {"description": "Valid editor session or agent API key required."}}


async def require_job_author(
    request: Request, service: AuthServiceDep, credentials: Credentials
) -> None:
    if credentials and credentials.credentials.startswith(API_KEY_PREFIX):
        await request.app.state.api_key_service.principal(credentials.credentials, "agent")
    else:
        await require_editor(service, credentials)


DEFINITION_ERRORS = {
    **JOB_AUTHOR_ERRORS,
    422: {
        "model": ErrorResponse,
        "description": "Invalid pass definition or reference.",
        "content": {
            "application/json": {
                "example": {
                    "code": "validation_error",
                    "detail": "validation_error",
                    "field_errors": [
                        {
                            "location": [
                                "body",
                                "definition",
                                "passes",
                                2,
                                "input",
                                "asset",
                                "$ref",
                            ],
                            "message": "Expected GaussianSplatAssetRef, got ImageAssetRef.",
                            "type": "incompatible_pass_output",
                        }
                    ],
                }
            }
        },
    },
}

LINKED_PASSES_EXAMPLE = json.dumps(
    {"name": "Place a generated chair", "definition": JOB_DEFINITION_EXAMPLE}, indent=2
)


@router.get(
    "",
    response_model=list[JobSummary],
    operation_id="listJobs",
    description="List all job types, newest first, with status, prompt, errors and result links.",
)
async def list_jobs(request: Request) -> list[JobSummary]:
    return await request.app.state.job_service.list()


@router.post(
    "",
    response_model=PassJob | Job,
    status_code=201,
    operation_id="createJob",
    dependencies=[Depends(require_job_author)],
    responses=DEFINITION_ERRORS,
    description=(
        "Create a pass job draft by supplying a definition. "
        "Legacy job requests can queue generation with start=true. "
        "This example generates an image and a 3D model, then replaces an anchor.\n\n"
        f"```json\n{LINKED_PASSES_EXAMPLE}\n```"
    ),
)
async def create_job(data: PassJobCreate | JobCreate, request: Request) -> Job:
    if isinstance(data, PassJobCreate):
        return await request.app.state.pass_job_service.create(data, request)
    return await request.app.state.job_service.create(data, request)


@router.get(
    "/{job_id}",
    response_model=PassJob | Job,
    operation_id="getJob",
    description="Read job status, surviving assets, and any pass definition and execution state.",
)
async def get_job(job_id: str, request: Request) -> Job:
    return await request.app.state.job_service.get(job_id, request)


@router.get(
    "/{job_id}/chat",
    operation_id="getJobChat",
    description="Read an editor's job draft and its conversation history.",
)
@authenticated
async def get_job_chat(job_id: UUID, request: Request) -> JobChat:
    return await request.app.state.job_chat_service.get(job_id, request)


@router.post(
    "/{job_id}/chat",
    operation_id="sendJobChatMessage",
    description="Ask the job draft agent to revise a definition, then return the saved draft.",
    responses={
        409: {"model": ErrorResponse, "description": "The draft changed or has been started."},
        422: {
            "model": ErrorResponse,
            "description": "The message or proposed definition is invalid.",
        },
        502: {"model": ErrorResponse, "description": "The draft agent request failed."},
        503: {"model": ErrorResponse, "description": "The draft agent is unavailable."},
    },
)
@authenticated
async def send_job_chat_message(job_id: UUID, data: JobChatMessage, request: Request) -> JobChat:
    return await request.app.state.job_chat_service.send(job_id, data, request)


@router.put(
    "/{job_id}/definition",
    operation_id="replaceJobDefinition",
    dependencies=[Depends(require_job_author)],
    responses=JOB_AUTHOR_ERRORS,
    description="Replace a draft job's entire definition. Starting a job locks its definition.",
)
async def replace_job_definition(job_id: UUID, data: JobDefinition, request: Request) -> PassJob:
    return await request.app.state.pass_job_service.replace(job_id, data, request)


@router.post(
    "/{job_id}/start",
    operation_id="startJob",
    dependencies=[Depends(require_job_author)],
    responses=JOB_AUTHOR_ERRORS,
    description="Queue a draft or resume a stopped job with its definition and completed passes.",
)
async def start_job(job_id: UUID, request: Request) -> PassJob:
    return await request.app.state.pass_job_service.start(job_id, request)


@router.post(
    "/{job_id}/stop",
    operation_id="stopJob",
    dependencies=[Depends(require_job_author)],
    responses=JOB_AUTHOR_ERRORS,
    description="Stop starting passes. An active pass can finish and its results are preserved.",
)
async def stop_job(job_id: UUID, request: Request) -> PassJob:
    return await request.app.state.pass_job_service.stop(job_id, request)


@router.post(
    "/{job_id}/passes/{pass_id}/start",
    operation_id="startJobPass",
    description="Mark the next pending pass in definition order as running.",
)
@authenticated
async def start_job_pass(job_id: UUID, pass_id: str, request: Request) -> PassJob:
    return await request.app.state.pass_job_service.start_pass(job_id, pass_id, request)


@router.post(
    "/{job_id}/passes/{pass_id}/complete",
    operation_id="completeJobPass",
    description=(
        "Mark a running pass successful and record its named outputs. Publish assets through "
        "the library first and submit their references in an array for each library output. "
        "Retry the same completion with the same output references."
    ),
)
@authenticated
async def complete_job_pass(
    job_id: UUID, pass_id: str, data: PassCompletion, request: Request
) -> PassJob:
    return await request.app.state.pass_job_service.complete(job_id, pass_id, data, request)


@router.post(
    "/{job_id}/passes/{pass_id}/fail",
    operation_id="failJobPass",
    description="Record an error on a running pass, fail the job, and preserve earlier outputs.",
)
@authenticated
async def fail_job_pass(job_id: UUID, pass_id: str, data: PassFailure, request: Request) -> PassJob:
    return await request.app.state.pass_job_service.fail(job_id, pass_id, data.error, request)


@router.get(
    "/{job_id}/image",
    operation_id="getJobImage",
    description="Read a generated PNG, including an unpublished image version from chat.",
    response_class=Response,
    responses={200: {"content": {"image/png": {"schema": {"type": "string", "format": "binary"}}}}},
)
async def get_job_image(job_id: str, request: Request):
    raw, media_type = await request.app.state.job_service.image_content(job_id)
    return Response(raw, media_type=media_type, headers={"Cache-Control": "no-store"})


@router.get(
    "/{job_id}/source-image",
    operation_id="getJobSourceImage",
    description="Read the surviving original image used as input to this job.",
    response_class=Response,
    responses={200: {"content": {"image/png": {"schema": {"type": "string", "format": "binary"}}}}},
)
async def get_job_source_image(job_id: str, request: Request):
    raw, media_type = await request.app.state.job_service.image_content(job_id, source=True)
    return Response(raw, media_type=media_type, headers={"Cache-Control": "no-store"})


@router.get(
    "/{job_id}/events",
    operation_id="streamJobStatus",
    description="Stream job status changes until the job leaves the active queue.",
    response_class=StreamingResponse,
    responses={200: {"content": {"text/event-stream": {"schema": {"type": "string"}}}}},
)
async def stream_job_status(job_id: str, request: Request) -> StreamingResponse:
    service = request.app.state.job_service
    job = await service.get(job_id, request)

    async def events():
        status, previous = job.status, None
        idle = 0
        while status is not None:
            if status != previous:
                yield f"event: job-status\ndata: {json.dumps({'status': status})}\n\n"
                previous, idle = status, 0
            elif idle >= 15:
                yield ": keepalive\n\n"
                idle = 0
            if status not in (JobStatus.QUEUED, JobStatus.RUNNING, JobStatus.STOPPING):
                return
            await asyncio.sleep(1)
            status = await service.status(job.id)
            idle += 1

    return StreamingResponse(
        events(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
