from collections.abc import Callable
from typing import Annotated, Any, TypeVar

from fastapi import APIRouter, BackgroundTasks, Depends, Request, Response
from fastapi.routing import APIRoute
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, ConfigDict, Field, SecretStr

from camera_path.services.api_keys import API_KEY_PREFIX, require_destructive_permission
from camera_path.services.auth import (
    MAX_EDITOR_PASSWORD_LENGTH,
    MIN_EDITOR_PASSWORD_LENGTH,
    AuthService,
)
from camera_path.services.password_reset import PASSWORD_RESET_CODE_LENGTH, PasswordResetService
from camera_path.services.second_factor import SecondFactorChannel

bearer = HTTPBearer(auto_error=False)
Credentials = Annotated[HTTPAuthorizationCredentials | None, Depends(bearer)]


def get_auth_service(request: Request) -> AuthService:
    return request.app.state.auth_service


AuthServiceDep = Annotated[AuthService, Depends(get_auth_service)]


async def require_editor(service: AuthServiceDep, credentials: Credentials) -> str:
    username, _ = await service.principal(credentials.credentials if credentials else None)
    return username


async def require_client(
    request: Request, service: AuthServiceDep, credentials: Credentials
) -> bool:
    if credentials and credentials.credentials.startswith(API_KEY_PREFIX):
        allow_destructive = await request.app.state.api_key_service.agent_allows_destructive(
            credentials.credentials
        )
        endpoint = request.scope.get("endpoint")
        if request.method == "DELETE" or getattr(endpoint, "__destructive__", False):
            require_destructive_permission(allow_destructive)
        return allow_destructive
    await require_editor(service, credentials)
    return True


ClientDestructivePermission = Annotated[bool, Depends(require_client)]


Endpoint = TypeVar("Endpoint", bound=Callable[..., Any])


def authenticated(endpoint: Endpoint) -> Endpoint:
    """Mark an endpoint before its @router decorator registers it."""
    endpoint.__requires_editor__ = True
    return endpoint


def client_authenticated(endpoint: Endpoint) -> Endpoint:
    """Allow either an editor session or an agent key on a client API operation."""
    endpoint.__requires_client__ = True
    return endpoint


def destructive_client_operation(endpoint: Endpoint) -> Endpoint:
    endpoint.__destructive__ = True
    return client_authenticated(endpoint)


class AuthenticatedRoute(APIRoute):
    """Attach the endpoint's authentication dependency at registration."""

    def __init__(self, path: str, endpoint: Callable[..., Any], **kwargs: Any) -> None:
        client = getattr(endpoint, "__requires_client__", False)
        if client or getattr(endpoint, "__requires_editor__", False):
            auth = require_client if client else require_editor
            dependencies = kwargs.get("dependencies") or []
            kwargs["dependencies"] = [
                Depends(auth),
                *(d for d in dependencies if d.dependency is not auth),
            ]
            description = (
                "Valid editor session or agent API key required."
                if client
                else "Valid editor JWT required."
            )
            kwargs["responses"] = {
                **(kwargs.get("responses") or {}),
                401: {"description": description},
            }
            if client and (
                "DELETE" in (kwargs.get("methods") or ())
                or getattr(endpoint, "__destructive__", False)
            ):
                kwargs["responses"][403] = {
                    "description": "Destructive permission required for agent keys."
                }
        super().__init__(path, endpoint, **kwargs)


class LoginRequest(BaseModel):
    username: str = Field(min_length=1, max_length=128)
    password: SecretStr = Field(min_length=1, max_length=1024)


class TokenResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    expires_in: int


class ChallengeResponse(BaseModel):
    challenge_id: str
    expires_in: int
    resend_after: int
    delivery_channel: SecondFactorChannel


class ChallengeRequest(BaseModel):
    challenge_id: str = Field(min_length=32, max_length=64, pattern=r"^[A-Za-z0-9_-]+$")


class VerifyRequest(ChallengeRequest):
    code: SecretStr = Field(min_length=6, max_length=6)


class PasswordResetRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    username: str = Field(min_length=1, max_length=128)
    current_password: SecretStr = Field(min_length=1, max_length=MAX_EDITOR_PASSWORD_LENGTH)


class PasswordResetResponse(BaseModel):
    challenge_id: str = Field(repr=False)


class PasswordResetConfirmation(ChallengeRequest):
    model_config = ConfigDict(extra="forbid")

    code: SecretStr = Field(
        min_length=PASSWORD_RESET_CODE_LENGTH, max_length=PASSWORD_RESET_CODE_LENGTH
    )
    current_password: SecretStr = Field(min_length=1, max_length=MAX_EDITOR_PASSWORD_LENGTH)
    new_password: SecretStr = Field(
        min_length=MIN_EDITOR_PASSWORD_LENGTH, max_length=MAX_EDITOR_PASSWORD_LENGTH
    )


def request_source(request: Request) -> str:
    # Uvicorn may resolve this through an explicitly trusted proxy. Never use
    # X-Forwarded-For directly because the public client can supply it.
    return request.client.host if request.client else "unknown"


class SessionResponse(BaseModel):
    username: str


router = APIRouter(prefix="/auth", tags=["Auth"], route_class=AuthenticatedRoute)


@router.post(
    "/password-reset/request",
    status_code=202,
    response_model=PasswordResetResponse,
    operation_id="requestEditorPasswordReset",
    summary="Request a password change code",
    description="Acknowledge every request. Deliver a code after verifying the current password.",
)
async def request_password_reset(
    data: PasswordResetRequest,
    service: AuthServiceDep,
    request: Request,
    response: Response,
    background: BackgroundTasks,
) -> PasswordResetResponse:
    reset = PasswordResetService(service)
    challenge_id = reset.request()
    background.add_task(
        reset.deliver,
        data.username,
        data.current_password.get_secret_value(),
        challenge_id,
        request_source(request),
    )
    response.headers["Cache-Control"] = "no-store"
    return PasswordResetResponse(challenge_id=challenge_id)


@router.post(
    "/password-reset/complete",
    status_code=204,
    operation_id="completeEditorPasswordReset",
    summary="Change the editor password",
    description="Verify the current password and code before replacing the password.",
    responses={
        400: {"description": "Invalid, exhausted, or expired reset challenge."},
        429: {"description": "Too many password reset attempts."},
    },
)
async def complete_password_reset(
    data: PasswordResetConfirmation, service: AuthServiceDep, request: Request
) -> None:
    await PasswordResetService(service).complete(
        data.challenge_id,
        data.code.get_secret_value(),
        data.current_password.get_secret_value(),
        data.new_password.get_secret_value(),
        request_source(request),
    )


@router.post(
    "/login",
    response_model=TokenResponse | ChallengeResponse,
    operation_id="loginEditor",
    summary="Sign in as the editor",
    description="Verify email/password and send a code; no JWT until confirmation.",
)
async def login(
    data: LoginRequest, service: AuthServiceDep, request: Request
) -> TokenResponse | ChallengeResponse:
    result = await service.login(
        data.username, data.password.get_secret_value(), request_source(request)
    )
    return TokenResponse(**result) if "access_token" in result else ChallengeResponse(**result)


@router.post(
    "/verify",
    response_model=TokenResponse,
    operation_id="verifyEditorCode",
    summary="Confirm the one-time sign-in code",
)
async def verify(data: VerifyRequest, service: AuthServiceDep, request: Request) -> TokenResponse:
    """Consume an unexpired one-time sign-in code and issue the editor JWT."""
    return TokenResponse(
        **await service.verify(
            data.challenge_id, data.code.get_secret_value(), request_source(request)
        )
    )


@router.post(
    "/resend",
    response_model=ChallengeResponse,
    operation_id="resendEditorCode",
    summary="Replace and resend the sign-in code",
)
async def resend(
    data: ChallengeRequest, service: AuthServiceDep, request: Request
) -> ChallengeResponse:
    """Replace the code after cooldown; preserve failed-attempt and sending budgets."""
    return ChallengeResponse(**await service.resend(data.challenge_id, request_source(request)))


@router.get(
    "/session",
    response_model=SessionResponse,
    operation_id="getEditorSession",
    summary="Read the editor session",
    description="Validate the JWT and return the editor name.",
)
async def current_session(username: Annotated[str, Depends(require_editor)]) -> SessionResponse:
    return SessionResponse(username=username)


@router.post(
    "/logout",
    status_code=204,
    operation_id="logoutEditor",
    summary="Sign out",
    description="Revoke the current JWT session on the server.",
)
@authenticated
async def logout(service: AuthServiceDep, credentials: Credentials) -> None:
    assert credentials is not None
    await service.logout(credentials.credentials)
