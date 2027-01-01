from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Header, Request, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.models.project import (
    ProjectCoverUpdate,
    ProjectCreate,
    ProjectDuplicate,
    ProjectMetadata,
    ProjectUpdateBody,
)
from camera_path.models.timeline import ProjectTimelineCapability
from camera_path.routers.auth import (
    AuthenticatedRoute,
    AuthServiceDep,
    ClientActor,
    Credentials,
    client_authenticated,
    destructive_client_operation,
)
from camera_path.routers.contract import (
    ERROR_RESPONSES,
    MUTATION_ERROR_RESPONSES,
    set_revision_etag,
)
from camera_path.routers.dependencies import (
    MutationGuard,
    PreconditionRequiredError,
    ProjectServiceDep,
    parse_if_match,
)
from camera_path.routers.resources.common import _metadata, _with_revision
from camera_path.services.api_keys import AgentKeyPrincipal
from camera_path.services.project_covers import get_cover, set_cover
from camera_path.services.project_duplicate import duplicate_project

router = APIRouter(route_class=AuthenticatedRoute)


@router.get(
    "/capabilities/project-timeline",
    tags=["Projects"],
    summary="Read project timeline authoring support",
    description=(
        "Advertise the seconds timeline create and patch contract and visibility authoring "
        "support for mixed-version clients."
    ),
    operation_id="getProjectTimelineCapability",
)
async def get_project_timeline_capability(response: Response) -> ProjectTimelineCapability:
    response.headers["Cache-Control"] = "no-store"
    return ProjectTimelineCapability(
        version=1,
        visibility_tracks=True,
        native_visibility_tracks=True,
        annotation_fade_tracks=True,
        fade_in_tracks=True,
        drop_in_tracks=True,
        explode_tracks=True,
        seconds_camera_aim=True,
    )


@router.post(
    "/projects",
    response_model=ProjectMetadata,
    status_code=status.HTTP_201_CREATED,
    tags=["Projects"],
    summary="Create a project",
    description="Create an empty project and return only project metadata.",
    operation_id="createProject",
)
@client_authenticated
async def create_project(
    data: ProjectCreate, service: ProjectServiceDep, response: Response
) -> ProjectMetadata:
    project = await service.create_project(data)
    _with_revision(response, project)
    return _metadata(project)


@router.post(
    "/projects/{project_id}/duplicate",
    response_model=ProjectMetadata,
    status_code=status.HTTP_201_CREATED,
    tags=["Projects"],
    summary="Duplicate a saved project",
    description=(
        "Create a new project from the source revision in If-Match, reusing its public Library "
        "files without copying comments, chat, jobs, undo history or proposals. Retry with the "
        "same request_id, name and original If-Match to get the same project's current metadata, "
        "even if the source has changed. A deleted copy is not recreated."
    ),
    operation_id="duplicateProject",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def duplicate_saved_project(
    project_id: str,
    data: ProjectDuplicate,
    request: Request,
    actor: ClientActor,
    auth: AuthServiceDep,
    credentials: Credentials,
    service: ProjectServiceDep,
    response: Response,
    if_match: Annotated[str | None, Header(alias="If-Match")] = None,
) -> ProjectMetadata:
    if if_match is None:
        raise PreconditionRequiredError("If-Match is required for this mutation")
    token = credentials.credentials if credentials else None

    async def authorize(session: AsyncSession) -> str:
        if isinstance(actor, AgentKeyPrincipal):
            if token is None:
                raise auth.unauthorized()
            key = await request.app.state.api_key_service.agent_principal(token, session=session)
            if (key.user_id, key.key_id) == (actor.user_id, actor.key_id):
                return f"agent:{actor.key_id}"
        else:
            editor = await auth.editor_principal(token, session=session)
            if (editor.user_id, editor.session_id) == (actor.user_id, actor.session_id):
                return f"editor:{actor.user_id}"
        raise auth.unauthorized()

    project = await duplicate_project(
        service.repository, project_id, parse_if_match(if_match), data, authorize=authorize
    )
    response.headers["Cache-Control"] = "no-store"
    _with_revision(response, project)
    return project


@router.get(
    "/projects",
    response_model=list[ProjectMetadata],
    tags=["Projects"],
    summary="List projects",
    description="Return project metadata without nested resources.",
    operation_id="listProjects",
)
async def list_projects(service: ProjectServiceDep) -> list[ProjectMetadata]:
    return await service.list_project_metadata()


@router.get(
    "/projects/{project_id}",
    response_model=ProjectMetadata,
    tags=["Projects"],
    summary="Get project metadata",
    description=(
        "Return project metadata including model bounds, viewport appearance and revision ETag."
    ),
    operation_id="getProject",
    responses=ERROR_RESPONSES,
)
async def get_project(
    project_id: str, service: ProjectServiceDep, response: Response
) -> ProjectMetadata:
    project = await service.get_project_metadata(project_id)
    _with_revision(response, project)
    return project


@router.put(
    "/projects/{project_id}/cover",
    response_model=ProjectMetadata,
    tags=["Projects"],
    summary="Set or remove the project cover",
    description="Attach a ready PNG, JPEG or WebP library image up to 20 MiB. Null removes it.",
    operation_id="setProjectCover",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def set_project_cover(
    project_id: str,
    data: ProjectCoverUpdate,
    service: ProjectServiceDep,
    request: Request,
    response: Response,
    _guard: MutationGuard,
) -> ProjectMetadata:
    project = await set_cover(
        service.repository,
        request.app.state.library_service,
        project_id,
        request.state.project_write_revision,
        str(data.asset_id) if data.asset_id else None,
    )
    _with_revision(response, project)
    return project


@router.get(
    "/projects/{project_id}/cover/{version}",
    response_class=Response,
    tags=["Projects"],
    summary="Read the current public project cover",
    description="Return the JPEG copy attached to the public project at this version.",
    operation_id="getProjectCover",
    responses={
        200: {"content": {"image/jpeg": {"schema": {"type": "string", "format": "binary"}}}},
        404: ERROR_RESPONSES[404],
    },
)
async def get_project_cover(project_id: str, version: str, service: ProjectServiceDep) -> Response:
    image = await get_cover(service.repository, project_id, version)
    return Response(
        image,
        media_type="image/jpeg",
        headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"},
    )


@router.patch(
    "/projects/{project_id}",
    response_model=ProjectMetadata,
    tags=["Projects"],
    summary="Update a project",
    description=(
        "Rename a project or patch its viewport appearance. Omitted fields stay unchanged; "
        "null clears an individual theme color or resets the vignette."
    ),
    operation_id="updateProject",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def update_project(
    project_id: str,
    data: ProjectUpdateBody,
    service: ProjectServiceDep,
    request: Request,
    response: Response,
    _guard: MutationGuard,
) -> ProjectMetadata:
    project = await service.update_project(
        project_id, data, expected_revision=request.state.project_write_revision
    )
    _with_revision(response, project)
    return _metadata(project)


@router.delete(
    "/projects/{project_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    tags=["Projects"],
    summary="Delete a project",
    description="Delete a project and all normalized resources.",
    operation_id="deleteProject",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def delete_project(
    project_id: str, service: ProjectServiceDep, request: Request, _guard: MutationGuard
) -> Response:
    expected_revision = request.state.project_write_revision
    await service.delete_project(project_id, expected_revision=expected_revision)
    response = Response(status_code=status.HTTP_204_NO_CONTENT)
    set_revision_etag(response, expected_revision)
    return response


@router.post(
    "/projects/{project_id}/reset",
    response_model=ProjectMetadata,
    tags=["Projects"],
    summary="Reset a project",
    description="Clear resource state while preserving project identity and metadata.",
    operation_id="resetProject",
    responses=MUTATION_ERROR_RESPONSES,
)
@destructive_client_operation
async def reset_project(
    project_id: str,
    service: ProjectServiceDep,
    request: Request,
    response: Response,
    _guard: MutationGuard,
) -> ProjectMetadata:
    project = await service.reset_project(
        project_id, expected_revision=request.state.project_write_revision
    )
    _with_revision(response, project)
    return _metadata(project)
