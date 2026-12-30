from collections.abc import Callable
from typing import Annotated, Any, Literal, TypeVar
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.routing import APIRoute
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import UUID4, BaseModel, ConfigDict, Field, SecretStr
from starlette.requests import HTTPConnection

from camera_path.routers.scene_edit_history_scope import SCENE_EDIT_LABELS
from camera_path.services.api_keys import (
    API_KEY_PREFIX,
    AgentKeyPrincipal,
    ApprovedLocalAgent,
    require_destructive_permission,
)
from camera_path.services.auth import (
    MAX_EDITOR_PASSWORD_LENGTH,
    MIN_EDITOR_PASSWORD_LENGTH,
    AuthService,
    EditorPrincipal,
)
from camera_path.services.authentik_editor import BINDING_COOKIE
from camera_path.services.second_factor import SecondFactorChannel
from camera_path.services.undo_manager import UndoManager, current_undo_manager

bearer = HTTPBearer(auto_error=False)
Credentials = Annotated[HTTPAuthorizationCredentials | None, Depends(bearer)]


def get_auth_service(request: Request) -> AuthService:
    return request.app.state.auth_service


AuthServiceDep = Annotated[AuthService, Depends(get_auth_service)]


async def require_editor_actor(
    service: AuthServiceDep, credentials: Credentials
) -> EditorPrincipal:
    actor = await service.editor_principal(credentials.credentials if credentials else None)
    if manager := current_undo_manager.get():
        manager.user_id = actor.user_id
    return actor


EditorActor = Annotated[EditorPrincipal, Depends(require_editor_actor)]


async def require_editor(service: AuthServiceDep, credentials: Credentials) -> str:
    return (await require_editor_actor(service, credentials)).username


async def require_client_actor(
    request: Request, service: AuthServiceDep, credentials: Credentials
) -> AgentKeyPrincipal | EditorPrincipal:
    if credentials and credentials.credentials.startswith(API_KEY_PREFIX):
        actor = await request.app.state.api_key_service.agent_principal(credentials.credentials)
        endpoint = request.scope.get("endpoint")
        if request.method == "DELETE" or getattr(endpoint, "__destructive__", False):
            require_destructive_permission(actor.allow_destructive)
        if manager := current_undo_manager.get():
            manager.user_id = actor.user_id
        return actor
    return await require_editor_actor(service, credentials)


ClientActor = Annotated[AgentKeyPrincipal | EditorPrincipal, Depends(require_client_actor)]


async def require_client(actor: ClientActor) -> bool:
    return actor.allow_destructive if isinstance(actor, AgentKeyPrincipal) else True


ClientDestructivePermission = Annotated[bool, Depends(require_client)]


async def require_project_data_actor(
    request: Request, service: AuthServiceDep, credentials: Credentials
) -> EditorPrincipal | ApprovedLocalAgent:
    if credentials and credentials.credentials.startswith(API_KEY_PREFIX):
        return await request.app.state.api_key_service.approved_local_agent(credentials.credentials)
    return await require_editor_actor(service, credentials)


ProjectDataActor = Annotated[
    EditorPrincipal | ApprovedLocalAgent, Depends(require_project_data_actor)
]


async def require_comment_client(
    request: Request, service: AuthServiceDep, credentials: Credentials
) -> EditorPrincipal | ApprovedLocalAgent:
    # The large comment submission routes authenticate before FastAPI reads the
    # body. Reuse that request-local principal for DI and message attribution.
    preauthenticated = getattr(request.state, "_preauthenticated_comment_client", None)
    if preauthenticated is not None:
        return preauthenticated
    return await authenticate_comment_client(
        request,
        service,
        credentials.credentials if credentials else None,
        destructive=request.method == "DELETE",
    )


async def authenticate_comment_client_before_body(request: Request) -> None:
    request.state._preauthenticated_comment_client = await require_comment_client(
        request, get_auth_service(request), await bearer(request)
    )


async def authenticate_comment_client(
    connection: HTTPConnection,
    service: AuthService,
    token: str | None,
    *,
    destructive: bool = False,
) -> EditorPrincipal | ApprovedLocalAgent:
    """The same credential policy for private comment REST reads and subscriptions."""
    if token and token.startswith(API_KEY_PREFIX):
        return await connection.app.state.api_key_service.local_comment_client(
            token, destructive=destructive
        )
    return await service.editor_principal(token)


CommentClientActor = Annotated[
    EditorPrincipal | ApprovedLocalAgent, Depends(require_comment_client)
]

Endpoint = TypeVar("Endpoint", bound=Callable[..., Any])


def authenticated(endpoint: Endpoint) -> Endpoint:
    """Mark an endpoint before its @router decorator registers it."""
    endpoint.__requires_editor__ = True
    return endpoint


def client_authenticated(endpoint: Endpoint) -> Endpoint:
    """Allow either an editor session or an agent key on a client API operation."""
    endpoint.__requires_client__ = True
    return endpoint


def project_data_authenticated(endpoint: Endpoint) -> Endpoint:
    """Allow an editor or approved local agent on an explicitly selected data route."""
    endpoint.__requires_project_data_actor__ = True
    return endpoint


def comment_client_authenticated(endpoint: Endpoint) -> Endpoint:
    """Allow an editor or self-issued local key for this comment operation only."""
    endpoint.__requires_comment_client__ = True
    return endpoint


def destructive_client_operation(endpoint: Endpoint) -> Endpoint:
    endpoint.__destructive__ = True
    return client_authenticated(endpoint)


class AuthenticatedRoute(APIRoute):
    """Attach the endpoint's authentication dependency at registration."""

    def __init__(self, path: str, endpoint: Callable[..., Any], **kwargs: Any) -> None:
        policies = {
            "__requires_client__": (
                require_client,
                "Valid editor session or agent API key required.",
            ),
            "__requires_editor__": (require_editor, "Valid editor JWT required."),
            "__requires_project_data_actor__": (
                require_project_data_actor,
                "Valid editor session or operator-approved local agent API key required.",
            ),
            "__requires_comment_client__": (
                require_comment_client,
                "Valid editor session or self-issued local client API key required.",
            ),
        }
        declared = [value for marker, value in policies.items() if getattr(endpoint, marker, False)]
        if len(declared) > 1:
            raise ValueError(f"Conflicting authentication policies on {path}")
        if declared:
            [(auth, description)] = declared
            dependencies = kwargs.get("dependencies") or []
            kwargs["dependencies"] = [
                Depends(auth),
                *(d for d in dependencies if d.dependency is not auth),
            ]
            kwargs["responses"] = {
                **(kwargs.get("responses") or {}),
                401: {"description": description},
            }
            if auth is require_project_data_actor:
                kwargs["openapi_extra"] = {
                    **(kwargs.get("openapi_extra") or {}),
                    "x-camera-path-auth": "approved-local-agent",
                }
            if auth is require_comment_client:
                kwargs["openapi_extra"] = {
                    **(kwargs.get("openapi_extra") or {}),
                    "x-camera-path-auth": "self-issued-local-client",
                }
            if (
                auth in {require_client, require_comment_client}
                and "DELETE" in (kwargs.get("methods") or ())
            ) or (auth is require_client and getattr(endpoint, "__destructive__", False)):
                kwargs["responses"][403] = {
                    "description": "Destructive permission required for agent keys."
                }
        super().__init__(path, endpoint, **kwargs)

    def get_route_handler(self):
        handler = super().get_route_handler()
        label = SCENE_EDIT_LABELS.get(self.operation_id)
        if label is None:
            return handler

        async def record_scene_edit(request: Request):
            manager = UndoManager(request.path_params["project_id"], label)
            token = current_undo_manager.set(manager)
            try:
                return await handler(request)
            finally:
                current_undo_manager.reset(token)

        return record_scene_edit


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


class ChangePasswordRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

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
    user_id: str
    session_id: UUID4 = Field(description="Non-credential identifier of this editor session.")


router = APIRouter(prefix="/auth", tags=["Auth"], route_class=AuthenticatedRoute)


class SignInMethod(BaseModel):
    method: Literal["password", "authentik"]


class AuthentikStartRequest(BaseModel):
    return_path: str = Field(default="/", min_length=1, max_length=2048)


class AuthentikStartResponse(BaseModel):
    authorize_url: str
    browser_binding: str


class AuthentikCallbackResponse(TokenResponse):
    return_path: str


@router.get(
    "/method", operation_id="getEditorSignInMethod", summary="Read the editor sign-in method"
)
async def sign_in_method(service: AuthServiceDep, response: Response) -> SignInMethod:
    """Select Authentik or the built-in password sign-in without exposing configuration secrets."""
    response.headers["Cache-Control"] = "no-store"
    return SignInMethod(method="authentik" if service.second_factor == "authentik" else "password")


@router.post(
    "/authentik/start",
    operation_id="startEditorAuthentikSignIn",
    summary="Start Authentik sign-in",
    include_in_schema=False,
)
async def authentik_start(
    data: AuthentikStartRequest, request: Request, response: Response
) -> AuthentikStartResponse:
    """Create a browser-bound single-use sign-in for the frontend server."""
    authentik = request.app.state.authentik_editor
    if authentik is None:
        raise HTTPException(404, "Authentik sign-in is disabled")
    response.headers["Cache-Control"] = "no-store"
    return AuthentikStartResponse(
        **await authentik.start(data.return_path, request_source(request))
    )


@router.get(
    "/authentik/callback",
    operation_id="completeEditorAuthentikSignIn",
    summary="Complete Authentik sign-in",
    include_in_schema=False,
)
async def authentik_callback(request: Request, response: Response) -> AuthentikCallbackResponse:
    """Consume the browser-bound flow and exchange an approved identity for an editor session."""
    authentik = request.app.state.authentik_editor
    if authentik is None:
        raise HTTPException(404, "Authentik sign-in is disabled")
    query = request.query_params
    if any(len(query.getlist(key)) > 1 for key in ("code", "state", "iss", "error")):
        raise HTTPException(400, "Invalid sign-in callback")
    response.headers.update({"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"})
    return AuthentikCallbackResponse(
        **await authentik.complete(
            code="" if "error" in query else query.get("code", ""),
            state=query.get("state", ""),
            binding=request.cookies.get(BINDING_COOKIE, ""),
            issuer=query.get("iss"),
        )
    )


@router.post(
    "/change-password",
    response_model=TokenResponse,
    operation_id="changeEditorPassword",
    summary="Change the signed-in editor's password",
    description="Verify the current password, rotate credentials and return a replacement session.",
    responses={
        400: {"description": "Incorrect current password or unchanged password."},
        429: {"description": "Too many password change attempts."},
    },
)
@authenticated
async def change_password(
    data: ChangePasswordRequest,
    service: AuthServiceDep,
    credentials: Credentials,
    request: Request,
    response: Response,
) -> TokenResponse:
    response.headers["Cache-Control"] = "no-store"
    return TokenResponse(
        **await service.change_password(
            credentials.credentials if credentials else None,
            data.current_password.get_secret_value(),
            data.new_password.get_secret_value(),
            request_source(request),
        )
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
    description="Validate the JWT and return the editor name, stable user ID and session ID.",
)
async def current_session(actor: EditorActor, response: Response) -> SessionResponse:
    response.headers["Cache-Control"] = "no-store"
    return SessionResponse(
        username=actor.username, user_id=actor.user_id, session_id=UUID(actor.session_id)
    )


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
