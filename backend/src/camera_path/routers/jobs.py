import json
from uuid import UUID

from fastapi import APIRouter, Request, Response
from fastapi.responses import StreamingResponse
from starlette.types import Receive, Scope, Send

from camera_path.models import ErrorResponse
from camera_path.routers.auth import (
    AuthenticatedRoute,
    ClientDestructivePermission,
    client_authenticated,
)
from camera_path.services.job_events import JobEventStreams, JobStream
from camera_path.services.job_pass_models import (
    JOB_DEFINITION_EXAMPLE,
    JobDefinition,
    PassCompletion,
    PassFailure,
    PassJobCreate,
)
from camera_path.services.jobs import Job, JobSummary, PassJob

router = APIRouter(prefix="/jobs", tags=["Jobs"], route_class=AuthenticatedRoute)

DEFINITION_ERRORS = {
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
    response_model=PassJob,
    status_code=201,
    operation_id="createJob",
    responses=DEFINITION_ERRORS,
    description=(
        "Create a pass job draft by supplying a definition. "
        "This example generates an image and a 3D model, then replaces an anchor.\n\n"
        f"```json\n{LINKED_PASSES_EXAMPLE}\n```"
    ),
)
@client_authenticated
async def create_job(data: PassJobCreate, request: Request) -> PassJob:
    return await request.app.state.pass_job_service.create(data, request)


@router.get(
    "/{job_id}",
    response_model=PassJob | Job,
    operation_id="getJob",
    description="Read job status, surviving assets, and any pass definition and execution state.",
)
async def get_job(job_id: str, request: Request) -> Job:
    return await request.app.state.job_service.get(job_id, request)


@router.put(
    "/{job_id}/definition",
    operation_id="replaceJobDefinition",
    description="Replace a draft job's entire definition. Starting a job locks its definition.",
)
@client_authenticated
async def replace_job_definition(job_id: UUID, data: JobDefinition, request: Request) -> PassJob:
    return await request.app.state.pass_job_service.replace(job_id, data, request)


@router.post(
    "/{job_id}/start",
    operation_id="startJob",
    description="Queue a draft or resume a stopped job with its definition and completed passes.",
    responses={403: {"description": "Destructive permission required to run anchor replacement."}},
)
@client_authenticated
async def start_job(
    job_id: UUID, request: Request, allow_destructive: ClientDestructivePermission
) -> PassJob:
    return await request.app.state.pass_job_service.start(
        job_id, request, allow_destructive=allow_destructive
    )


@router.post(
    "/{job_id}/stop",
    operation_id="stopJob",
    description="Stop starting passes. An active pass can finish and its results are preserved.",
)
@client_authenticated
async def stop_job(job_id: UUID, request: Request) -> PassJob:
    return await request.app.state.pass_job_service.stop(job_id, request)


@router.post(
    "/{job_id}/passes/{pass_id}/start",
    operation_id="startJobPass",
    description="Mark the next pending pass in definition order as running.",
)
@client_authenticated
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
@client_authenticated
async def complete_job_pass(
    job_id: UUID, pass_id: str, data: PassCompletion, request: Request
) -> PassJob:
    return await request.app.state.pass_job_service.complete(job_id, pass_id, data, request)


@router.post(
    "/{job_id}/passes/{pass_id}/fail",
    operation_id="failJobPass",
    description="Record an error on a running pass, fail the job, and preserve earlier outputs.",
)
@client_authenticated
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


class JobStatusResponse(StreamingResponse):
    def __init__(self, service: JobEventStreams, stream: JobStream) -> None:
        super().__init__(
            service.events(stream),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )
        self.service = service
        self.stream = stream

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            await self.service.close(self.stream)


@router.get(
    "/{job_id}/events",
    operation_id="streamJobStatus",
    description="Stream job status changes until the job leaves the active queue.",
    response_class=StreamingResponse,
    responses={
        200: {"content": {"text/event-stream": {"schema": {"type": "string"}}}},
        429: {"description": "Too many concurrent job status streams."},
    },
)
async def stream_job_status(job_id: str, request: Request) -> StreamingResponse:
    service = request.app.state.job_event_streams
    return JobStatusResponse(service, await service.subscribe(job_id))
