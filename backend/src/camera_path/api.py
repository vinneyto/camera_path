from __future__ import annotations

import asyncio
from contextlib import AsyncExitStack, asynccontextmanager
from functools import partial
from pathlib import Path
from typing import Any

from fastapi import FastAPI, Request
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.openapi.utils import get_openapi
from fastapi.responses import FileResponse, JSONResponse
from scalar_fastapi import get_scalar_api_reference
from starlette.exceptions import HTTPException as StarletteHTTPException

from camera_path.agent.command_executor import CommandExecutor
from camera_path.agent.scene_tools import SceneAgentTools
from camera_path.agent.trajectory_agent import TrajectoryAgent
from camera_path.chat_agent import ChatAgent
from camera_path.composition import API_PREFIX, with_infrastructure
from camera_path.config import Settings
from camera_path.hermes_comment_worker_setup import HermesCommentWorkerSetup, probe_managed_provider
from camera_path.persistence.records import EditorSettingsRecord, UserSettingsRecord
from camera_path.repositories import (
    ProjectNotFoundError,
    RevisionConflictError,
)
from camera_path.repositories.area_measurement import (
    AreaMeasurementNotFoundError,
    AreaMeasurementRepository,
)
from camera_path.repositories.auth import AuthRepository
from camera_path.repositories.distance_measurement import (
    DistanceMeasurementNotFoundError,
    DistanceMeasurementRepository,
)
from camera_path.repositories.exceptions import ReferenceConflictError
from camera_path.repositories.library import LibraryRepository
from camera_path.repositories.scene_object import SceneObjectRepository
from camera_path.repositories.user_settings import UserSettingsRepository
from camera_path.request_logging import RequestFailureLogging, log_request_failure
from camera_path.routers.agent_provider_settings import router as agent_provider_settings_router
from camera_path.routers.api import router as business_router
from camera_path.routers.api_keys import router as api_key_router
from camera_path.routers.area_measurements import router as area_measurement_router
from camera_path.routers.auth import router as auth_router
from camera_path.routers.chat_attachments import router as chat_attachment_router
from camera_path.routers.cli_auth import router as cli_auth_router
from camera_path.routers.comment_events import comment_event_router
from camera_path.routers.comment_pins import router as comment_pin_router
from camera_path.routers.comment_scene_diff import router as comment_scene_diff_router
from camera_path.routers.dependencies import PreconditionRequiredError
from camera_path.routers.distance_measurements import router as distance_measurement_router
from camera_path.routers.inference import router as inference_router
from camera_path.routers.jobs import router as jobs_router
from camera_path.routers.library import router as library_router
from camera_path.routers.pass_inference import router as pass_inference_router
from camera_path.routers.profile import router as profile_router
from camera_path.routers.resources import router as resource_router
from camera_path.routers.scene_objects import router as scene_object_router
from camera_path.routers.telegram_auth import router as telegram_auth_router
from camera_path.services import (
    AnchorService,
    ChatMessageConflictError,
    ChatService,
    ProjectService,
    ScenePointService,
    TimelineService,
    TrajectoryService,
)
from camera_path.services.agent_provider_settings import AgentProviderStore
from camera_path.services.api_keys import ApiKeyService
from camera_path.services.app_dependencies import AppDependencies
from camera_path.services.area_measurements import AreaMeasurementService
from camera_path.services.auth import AuthService
from camera_path.services.authentik_editor import AuthentikEditor
from camera_path.services.cli_auth import CliAuthService
from camera_path.services.comment_annotations import CommentAnnotations
from camera_path.services.comment_events import CommentEventHub
from camera_path.services.comment_pins import CommentPins
from camera_path.services.comment_proposal_versions import CommentProposalVersions
from camera_path.services.comment_scene_diffs import CommentSceneDiffs
from camera_path.services.comment_threads import CommentThreads
from camera_path.services.distance_measurements import DistanceMeasurementService
from camera_path.services.hermes_comment_dispatch import HermesCommentDispatcher
from camera_path.services.hermes_comment_work import HermesCommentWork
from camera_path.services.image_jobs import ImageJobs
from camera_path.services.inference import InferenceService
from camera_path.services.inference_artifacts import InferenceArtifacts
from camera_path.services.job_events import JobEventStreams, ResourceEventStreams
from camera_path.services.job_pass_models import PASS_OUTPUTS
from camera_path.services.jobs import JobService
from camera_path.services.library import LibraryService
from camera_path.services.library_metadata import LibraryError
from camera_path.services.library_storage import LibraryStorageError
from camera_path.services.marker_conversions import MarkerConversions
from camera_path.services.pass_jobs import PassJobService
from camera_path.services.scene_objects import SceneObjectService
from camera_path.services.telegram_enrollment import TelegramEnrollment
from camera_path.services.user_settings import EditorSettingsService, UserSettingsService
from camera_path.trajectory import GeometryError

OPENAPI_URL = f"{API_PREFIX}/openapi.json"
JOB_SKILL_PATH = "/skills/camera-path-job-execution/v1/SKILL.md"
JOB_SKILL_FILE = (
    Path(__file__).with_name("skills") / "camera-path-job-execution" / "v1" / "SKILL.md"
)
ETAG_OPERATION_IDS = {
    "createProject",
    "getProject",
    "listAnchors",
    "updateProject",
    "setProjectCover",
    "resetProject",
    "createAnchor",
    "updateAnchor",
    "deleteAnchor",
    "replaceAnchorWithAsset",
    "listScenePoints",
    "listCommentPins",
    "createCommentPin",
    "updateCommentPin",
    "getCommentThread",
    "createCommentThread",
    "appendCommentThreadMessage",
    "setCommentThreadWorkflow",
    "createScenePoint",
    "updateScenePoint",
    "deleteScenePoint",
    "getTrajectory",
    "clearTrajectory",
    "createSplineSegment",
    "createSpiralSegment",
    "deleteTrajectorySegment",
    "getCompiledTrajectory",
    "getSpeedTimeline",
    "updateMotionProfile",
    "createSpeedKeyframe",
    "updateSpeedKeyframe",
    "deleteSpeedKeyframe",
    "getAimTimeline",
    "updateCameraTrack",
    "createCameraAimKeyframe",
    "updateCameraAimKeyframe",
    "deleteCameraAimKeyframe",
    "getOrientationTimeline",
    "updateCameraOrientation",
    "createCameraOrientationKeyframe",
    "updateCameraOrientationKeyframe",
    "deleteCameraOrientationKeyframe",
    "createDepthOfFieldKeyframe",
    "updateDepthOfFieldKeyframe",
    "deleteDepthOfFieldKeyframe",
    "getDepthOfFieldTimeline",
    "getLidarTimeline",
    "setLidarTimeline",
    "deleteLidarTimeline",
    "listChatMessages",
    "listSceneObjects",
    "createSceneObject",
    "updateSceneObject",
    "deleteSceneObject",
    "clearProjectChat",
    "createChatMessage",
    "saveUserChatMessage",
}


def _is_versioned(request: Request) -> bool:
    return request.url.path.startswith(f"{API_PREFIX}/")


def _error_content(
    request: Request,
    code: str,
    detail: str,
    field_errors: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    if not _is_versioned(request):
        if field_errors is not None:
            return {"detail": field_errors}
        return {"detail": detail}
    content: dict[str, Any] = {"code": code, "detail": detail}
    if field_errors is not None:
        content["field_errors"] = field_errors
    return content


@with_infrastructure
def create_app(configured: Settings, dependencies: AppDependencies) -> FastAPI:
    project_repository = dependencies.repository
    storage = dependencies.library_storage
    comment_event_hub = CommentEventHub()
    library_service = LibraryService(
        LibraryRepository(project_repository.session_factory), storage, events=comment_event_hub
    )
    scene_object_service = SceneObjectService(
        SceneObjectRepository(project_repository.session_factory),
        library_service.repository,
        storage,
        events=comment_event_hub,
    )
    project_service = ProjectService(project_repository, comment_event_hub)
    anchor_service = AnchorService(project_repository)
    scene_point_service = ScenePointService(project_repository)
    trajectory_service = TrajectoryService(project_repository, configured.compile_tolerance)
    timeline_service = TimelineService(project_repository)
    chat_service = ChatService(project_repository, library_service)
    job_service = JobService(
        library_service,
        generation_enabled=True,
        image_settings=dependencies.image_job_settings,
    )
    inference = InferenceService(job_service)
    inference_artifacts = InferenceArtifacts(
        job_service, default_rotation_deg=configured.generation_default_rotation_deg
    )
    image_jobs = ImageJobs(job_service, dependencies.image_generate)
    comment_scene_diffs = CommentSceneDiffs(scene_object_service)
    agent_provider_store = AgentProviderStore(
        project_repository.session_factory, configured.hermes_comment_settings_key
    )
    hermes_comments = (
        HermesCommentDispatcher(
            HermesCommentWork(project_repository.session_factory, comment_event_hub),
            database_url=configured.database_url,
            timeout_seconds=configured.hermes_comment_timeout_seconds,
            worker=HermesCommentWorkerSetup(configured, agent_provider_store),
            provider_store=agent_provider_store,
        )
        if configured.hermes_comment_enabled
        else None
    )
    comment_threads = CommentThreads(
        project_repository,
        CommentAnnotations(library_service.import_journal),
        comment_event_hub,
        on_hermes_input_committed=hermes_comments.notify if hermes_comments is not None else None,
    )
    pass_job_service = PassJobService(job_service, inference)
    command_executor = CommandExecutor(
        project_repository,
        trajectory_service,
        SceneAgentTools(
            project_repository,
            library_service,
            job_service,
            scene_object_service,
            chat_service.attachments,
            pass_job_service,
        ),
    )
    agent: ChatAgent = TrajectoryAgent(
        project_repository,
        trajectory_service,
        chat_service,
        configured.openai_model,
        configured.openai_api_key.get_secret_value() if configured.openai_api_key else None,
        commands=command_executor,
    )

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        async with AsyncExitStack() as cleanup:
            if dependencies.owns_repository:
                cleanup.push_async_callback(project_repository.close)
            initialize = getattr(project_repository, "initialize", None)
            if initialize is not None:
                await initialize()
            await agent_provider_store.record_managed_mode()
            await inference.activate()
            if hermes_comments is not None:
                await cleanup.enter_async_context(hermes_comments.activate())
            tasks = [
                asyncio.create_task(inference.run(inference_artifacts)),
                asyncio.create_task(image_jobs.run()),
            ]
            try:
                yield
            finally:
                for task in tasks:
                    task.cancel()
                outcomes = await asyncio.gather(*tasks, return_exceptions=True)
                for outcome in outcomes:
                    if isinstance(outcome, BaseException) and not isinstance(
                        outcome, asyncio.CancelledError
                    ):
                        raise outcome

    application = FastAPI(
        title="Camera Path API",
        summary="Semantic 3D camera trajectory authoring API",
        description=(
            "Create camera-path projects, author scene and trajectory data, edit playback "
            "timelines, and run the trajectory agent. Canonical operations use project revision "
            "ETags for optimistic concurrency."
        ),
        version="1.0.0",
        lifespan=lifespan,
        openapi_url=OPENAPI_URL,
        docs_url=None,
        redoc_url=None,
        openapi_tags=[
            {"name": "Projects", "description": "Project lifecycle and metadata."},
            {"name": "Anchors", "description": "Lifted trajectory anchors."},
            {
                "name": "Comment pins",
                "description": "Plain-text comments at world-space positions.",
            },
            {"name": "Scene points", "description": "Named world-space reference points."},
            {"name": "Trajectory", "description": "Trajectory segments and compilation."},
            {"name": "Timelines", "description": "Motion and camera control timelines."},
            {"name": "Chat", "description": "Trajectory-agent chat operations."},
            {"name": "Library", "description": "Uploaded 3DGS assets, independent of projects."},
            {
                "name": "Jobs",
                "description": "Declarative job definitions and pass execution.",
                "externalDocs": {
                    "description": "Camera Path job execution skill for agents",
                    "url": f"https://api.camerapath.dev{JOB_SKILL_PATH}",
                },
            },
            {"name": "Scene objects", "description": "Project scene graph and local transforms."},
            {"name": "Distance measurements", "description": "Saved world-space distances."},
            {"name": "Profile", "description": "Settings of the current user."},
            {"name": "Admin", "description": "Installation-wide settings for the editor."},
            {"name": "API keys", "description": "Issue and revoke agent and worker keys."},
        ],
    )
    application.state.project_service = project_service
    application.state.comment_pins = CommentPins(project_repository, comment_event_hub)
    application.state.comment_threads = comment_threads
    application.state.comment_event_hub = comment_event_hub
    application.state.marker_conversions = MarkerConversions(project_repository, comment_event_hub)
    application.state.image_jobs = image_jobs
    application.state.agent_provider_store = agent_provider_store
    application.state.probe_agent_provider = partial(probe_managed_provider, configured)

    @application.exception_handler(LibraryError)
    async def library_error(request: Request, error: LibraryError) -> JSONResponse:
        if error.status >= 500:
            log_request_failure(request, error, error.status)
        return JSONResponse(
            status_code=error.status,
            content=_error_content(request, error.code, error.code, error.field_errors),
        )

    @application.exception_handler(LibraryStorageError)
    async def storage_error(request: Request, error: LibraryStorageError) -> JSONResponse:
        log_request_failure(request, error, 502)
        return JSONResponse(
            status_code=502,
            content=_error_content(request, "storage_unavailable", "Library storage unavailable"),
        )

    application.state.job_service = job_service
    application.state.job_event_streams = JobEventStreams(job_service.event_snapshot)
    application.state.project_event_streams = ResourceEventStreams(
        project_repository.get_revision,
        "project-revision",
        lambda revision: {"revision": revision},
        lambda _revision: True,
    )
    application.state.pass_job_service = pass_job_service
    application.state.library_service = library_service
    application.state.scene_object_service = scene_object_service
    application.state.distance_measurement_service = DistanceMeasurementService(
        DistanceMeasurementRepository(project_repository.session_factory)
    )
    application.state.area_measurement_service = AreaMeasurementService(
        AreaMeasurementRepository(project_repository.session_factory)
    )
    application.state.comment_scene_diffs = comment_scene_diffs
    application.state.comment_proposal_versions = CommentProposalVersions(scene_object_service)
    application.state.project_repository = project_repository
    application.state.auth_service = AuthService(
        AuthRepository(project_repository.session_factory), configured, dependencies.second_factor
    )
    application.state.authentik_editor = (
        AuthentikEditor(application.state.auth_service)
        if configured.auth_second_factor == "authentik"
        else None
    )
    application.state.telegram_enrollment = TelegramEnrollment(
        application.state.auth_service, dependencies.telegram_bot
    )
    application.state.api_key_service = ApiKeyService(application.state.auth_service)
    application.state.cli_auth_service = CliAuthService(
        application.state.auth_service, configured.cli_web_url
    )
    application.state.inference = inference
    application.state.inference_artifacts = inference_artifacts
    application.state.dev_user_id = configured.dev_user_id
    application.state.user_settings_service = UserSettingsService(
        UserSettingsRepository(project_repository.session_factory, UserSettingsRecord)
    )
    application.state.editor_settings_service = EditorSettingsService(
        UserSettingsRepository(project_repository.session_factory, EditorSettingsRecord)
    )
    application.state.anchor_service = anchor_service
    application.state.scene_point_service = scene_point_service
    application.state.trajectory_service = trajectory_service
    application.state.timeline_service = timeline_service
    application.state.chat_service = chat_service
    application.state.command_executor = command_executor
    application.state.trajectory_agent = agent
    application.state.project_mutation_locks: dict[str, asyncio.Lock] = {}
    application.add_middleware(RequestFailureLogging)
    application.add_middleware(
        CORSMiddleware,
        allow_origins=configured.cors_origin_list,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=["ETag"],
    )

    @application.get("/health", include_in_schema=False, response_model=None)
    async def health() -> dict[str, str] | JSONResponse:
        if hermes_comments is not None and hermes_comments.health != "ok":
            return JSONResponse(
                status_code=503,
                content={"status": "degraded", "hermes_comment_dispatcher": hermes_comments.health},
            )
        return {"status": "ok"}

    @application.get(JOB_SKILL_PATH, include_in_schema=False)
    async def job_execution_skill() -> FileResponse:
        return FileResponse(JOB_SKILL_FILE, media_type="text/markdown")

    @application.get("/docs", include_in_schema=False)
    async def scalar_docs():
        return get_scalar_api_reference(
            openapi_url=application.openapi_url or OPENAPI_URL,
            title=f"{application.title} — Scalar",
        )

    @application.exception_handler(ProjectNotFoundError)
    async def project_not_found(request: Request, error: ProjectNotFoundError) -> JSONResponse:
        detail = f"project {error.args[0]} not found"
        return JSONResponse(
            status_code=404,
            content=_error_content(request, "project_not_found", detail),
        )

    @application.exception_handler(GeometryError)
    async def invalid_geometry(request: Request, error: GeometryError) -> JSONResponse:
        return JSONResponse(
            status_code=422,
            content=_error_content(request, "invalid_geometry", str(error)),
        )

    @application.exception_handler(DistanceMeasurementNotFoundError)
    @application.exception_handler(AreaMeasurementNotFoundError)
    async def measurement_not_found(
        request: Request, error: DistanceMeasurementNotFoundError | AreaMeasurementNotFoundError
    ) -> JSONResponse:
        return JSONResponse(
            status_code=404,
            content=_error_content(request, "not_found", str(error)),
        )

    @application.exception_handler(RevisionConflictError)
    async def revision_conflict(request: Request, error: RevisionConflictError) -> JSONResponse:
        return JSONResponse(
            status_code=409,
            content=_error_content(request, "revision_conflict", str(error)),
        )

    @application.exception_handler(ReferenceConflictError)
    async def reference_conflict(request: Request, error: ReferenceConflictError) -> JSONResponse:
        return JSONResponse(
            status_code=409, content=_error_content(request, "reference_conflict", str(error))
        )

    @application.exception_handler(PreconditionRequiredError)
    async def precondition_required(
        request: Request, error: PreconditionRequiredError
    ) -> JSONResponse:
        return JSONResponse(
            status_code=428,
            content=_error_content(request, "if_match_required", str(error)),
        )

    @application.exception_handler(ChatMessageConflictError)
    async def chat_message_conflict(
        request: Request, error: ChatMessageConflictError
    ) -> JSONResponse:
        return JSONResponse(
            status_code=409,
            content=_error_content(request, "chat_message_conflict", str(error)),
        )

    @application.exception_handler(RequestValidationError)
    async def validation_error(request: Request, error: RequestValidationError) -> JSONResponse:
        if not _is_versioned(request):
            return JSONResponse(
                status_code=422,
                content={"detail": jsonable_encoder(error.errors())},
            )
        fields = [
            {
                "location": list(item["loc"]),
                "message": item["msg"],
                "type": item["type"],
            }
            for item in error.errors()
        ]
        return JSONResponse(
            status_code=422,
            content=_error_content(
                request, "validation_error", "Request validation failed", fields
            ),
        )

    @application.exception_handler(StarletteHTTPException)
    async def http_error(request: Request, error: StarletteHTTPException) -> JSONResponse:
        if error.status_code >= 500:
            log_request_failure(request, error, error.status_code)
        codes = {
            404: "not_found",
            409: "reference_conflict",
            502: "upstream_error",
            503: "agent_unavailable",
        }
        return JSONResponse(
            status_code=error.status_code,
            content=_error_content(
                request, codes.get(error.status_code, "http_error"), str(error.detail)
            ),
            headers=error.headers,
        )

    application.include_router(resource_router, prefix=API_PREFIX)
    application.include_router(auth_router, prefix=API_PREFIX)
    application.include_router(telegram_auth_router, prefix=API_PREFIX)
    application.include_router(api_key_router, prefix=API_PREFIX)
    application.include_router(cli_auth_router, prefix=API_PREFIX)
    application.include_router(inference_router, prefix=API_PREFIX)
    application.include_router(pass_inference_router, prefix=API_PREFIX)
    application.include_router(library_router, prefix=API_PREFIX)
    application.include_router(chat_attachment_router, prefix=API_PREFIX)
    application.include_router(jobs_router, prefix=API_PREFIX)
    application.include_router(scene_object_router, prefix=API_PREFIX)
    application.include_router(distance_measurement_router, prefix=API_PREFIX)
    application.include_router(area_measurement_router, prefix=API_PREFIX)
    application.include_router(comment_pin_router, prefix=API_PREFIX)
    application.include_router(comment_scene_diff_router, prefix=API_PREFIX)
    application.include_router(
        comment_event_router(
            entry.strip()
            for entry in configured.comment_event_browser_origins.split(",")
            if entry.strip()
        ),
        prefix=API_PREFIX,
    )
    application.include_router(profile_router, prefix=API_PREFIX)
    application.include_router(agent_provider_settings_router, prefix=API_PREFIX)
    application.include_router(business_router, include_in_schema=False)

    def versioned_openapi() -> dict[str, Any]:
        if application.openapi_schema is not None:
            return application.openapi_schema
        schema = get_openapi(
            title=application.title,
            version=application.version,
            summary=application.summary,
            description=application.description,
            routes=application.routes,
            tags=application.openapi_tags,
        )
        components = schema["components"]["schemas"]
        for pass_type, outputs in PASS_OUTPUTS.items():
            components[pass_type.__name__]["x-pass-outputs"] = {
                name: output.openapi() for name, output in outputs.items()
            }
        for path, path_item in schema["paths"].items():
            if not path.startswith(f"{API_PREFIX}/"):
                continue
            for method, operation in path_item.items():
                if method not in {"post", "put", "patch", "delete"} or (
                    "{project_id}" not in path
                    and operation.get("operationId") != "replaceInferencePassAnchor"
                ):
                    continue
                for parameter in operation.get("parameters", []):
                    if parameter["in"] == "header" and parameter["name"] == "If-Match":
                        parameter["required"] = True
                        parameter["schema"] = {"type": "string", "examples": ['"4"']}
            for operation in path_item.values():
                if not isinstance(operation, dict) or operation.get("operationId") not in (
                    ETAG_OPERATION_IDS
                ):
                    continue
                for response in operation.get("responses", {}).values():
                    if "content" in response and any(
                        media_type == "application/json" for media_type in response["content"]
                    ):
                        response.setdefault("headers", {})["ETag"] = {
                            "description": "Revision of the returned project snapshot.",
                            "schema": {"type": "string", "examples": ['"4"']},
                        }
                        break
        application.openapi_schema = schema
        return schema

    application.openapi = versioned_openapi
    return application


app = create_app()
