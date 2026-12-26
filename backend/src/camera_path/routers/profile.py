from typing import Annotated

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response

from camera_path.models import ErrorResponse
from camera_path.routers.auth import (
    AuthenticatedRoute,
    EditorActor,
    authenticated,
    client_authenticated,
)
from camera_path.services.user_settings import (
    EditorSettings,
    EditorSettingsService,
    EditorSettingsUpdate,
    UserSettings,
    UserSettingsService,
    UserSettingsUpdate,
)

router = APIRouter(route_class=AuthenticatedRoute, prefix="/profile", tags=["Profile"])


def get_current_user_id(request: Request) -> str:
    """Shared published viewer profile for editor and agent clients.

    Preserve the existing profile key so M2 preferences survive the migration.
    Editor localStorage restoration is independent of this backend fallback.
    """
    return request.app.state.dev_user_id


def get_user_settings_service(request: Request) -> UserSettingsService:
    return request.app.state.user_settings_service


CurrentUser = Annotated[str, Depends(get_current_user_id)]
UserSettingsServiceDep = Annotated[UserSettingsService, Depends(get_user_settings_service)]


@router.get(
    "/settings",
    response_model=UserSettings,
    operation_id="getUserSettings",
    description="Read the current user's settings; unset preferences default to enabled.",
)
async def get_user_settings(user_id: CurrentUser, service: UserSettingsServiceDep) -> UserSettings:
    return await service.get(user_id)


@router.patch(
    "/settings",
    response_model=UserSettings,
    operation_id="updateUserSettings",
    description="Save only supplied preferences for the current user, independently of projects.",
    responses={422: {"model": ErrorResponse, "description": "Invalid profile settings."}},
)
@client_authenticated
async def update_user_settings(
    data: UserSettingsUpdate, user_id: CurrentUser, service: UserSettingsServiceDep
) -> UserSettings:
    return await service.update(user_id, data)


def get_editor_settings_service(request: Request) -> EditorSettingsService:
    return request.app.state.editor_settings_service


def require_settings_owner(
    actor: EditorActor,
    response: Response,
    expected_session: Annotated[
        str,
        Header(
            alias="X-Camera-Path-Settings-Session",
            description="Session ID from the initiating editor session; not an auth credential.",
        ),
    ],
) -> str:
    if expected_session != actor.session_id:
        raise HTTPException(409, "The editor session changed")
    response.headers["Cache-Control"] = "no-store"
    return actor.user_id


SettingsOwner = Annotated[str, Depends(require_settings_owner)]
EditorSettingsServiceDep = Annotated[EditorSettingsService, Depends(get_editor_settings_service)]


@router.get(
    "/editor-settings",
    response_model=EditorSettings,
    response_model_exclude_none=True,
    operation_id="getEditorSettings",
    summary="Read personal editor preferences",
    description="Read only saved preferences belonging to the authenticated editor's account.",
    responses={409: {"description": "The initiating editor session is no longer current."}},
)
@authenticated
async def get_editor_settings(
    owner: SettingsOwner, service: EditorSettingsServiceDep
) -> EditorSettings:
    return await service.get(owner)


@router.patch(
    "/editor-settings",
    response_model=EditorSettings,
    response_model_exclude_none=True,
    operation_id="updateEditorSettings",
    summary="Save personal editor preferences",
    description="Update only the supplied preferences on the authenticated editor's account.",
    responses={
        409: {"description": "The initiating editor session is no longer current."},
        422: {"model": ErrorResponse, "description": "Invalid profile settings."},
    },
)
@authenticated
async def update_editor_settings(
    data: EditorSettingsUpdate, owner: SettingsOwner, service: EditorSettingsServiceDep
) -> EditorSettings:
    return await service.update(owner, data)
