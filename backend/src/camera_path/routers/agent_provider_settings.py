import asyncio
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from sqlalchemy.exc import SQLAlchemyError

from camera_path.models import ErrorResponse
from camera_path.routers.auth import (
    AuthenticatedRoute,
    authenticated,
    bearer,
    get_auth_service,
    require_editor_actor,
)
from camera_path.services.agent_provider_settings import (
    AgentProviderSettings,
    AgentProviderStore,
    AgentProviderTestRequest,
    AgentProviderTestResult,
    AgentProviderUpdate,
    ProviderSettingsUnavailable,
)

MAX_REQUEST_BYTES = 32 * 1024
PRIVATE = {"Cache-Control": "private, no-store"}
UNAVAILABLE = "Managed comment agent provider settings are unavailable"


class ProviderSettingsRoute(AuthenticatedRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()

        async def private_request(request: Request) -> Response:
            if request.method != "GET":
                # FastAPI reads the body before solving its registered dependency.
                await require_editor_actor(get_auth_service(request), await bearer(request))
            received = 0

            async def receive():
                nonlocal received
                message = await request.receive()
                received += len(message.get("body", b""))
                if received > MAX_REQUEST_BYTES:
                    raise HTTPException(
                        413, "Provider settings request is too large", headers=PRIVATE
                    )
                return message

            try:
                response = await handler(Request(request.scope, receive))
            except RequestValidationError:
                # Even validation locations can include attacker-supplied field names.
                return JSONResponse(
                    status_code=422,
                    content={
                        "code": "validation_error",
                        "detail": "Invalid provider settings request",
                    },
                    headers=PRIVATE,
                )
            response.headers.update(PRIVATE)
            return response

        return private_request


router = APIRouter(
    prefix="/admin/agent-provider", tags=["Admin"], route_class=ProviderSettingsRoute
)


def get_provider_store(request: Request) -> AgentProviderStore:
    return request.app.state.agent_provider_store


Store = Annotated[AgentProviderStore, Depends(get_provider_store)]
UNAVAILABLE_RESPONSE = {"model": ErrorResponse, "description": UNAVAILABLE + "."}
BODY_ERRORS = {
    413: {"model": ErrorResponse, "description": "Provider settings request is too large."},
    422: {"model": ErrorResponse, "description": "Invalid provider settings request."},
}


@router.get(
    "",
    operation_id="getAgentProviderSettings",
    summary="Read comment agent provider settings",
    description="Read installation-wide model settings and whether a managed API key is saved. "
    "The key is never returned.",
    responses={503: UNAVAILABLE_RESPONSE},
)
@authenticated
async def get_agent_provider_settings(store: Store) -> AgentProviderSettings:
    try:
        return await store.get()
    except (ProviderSettingsUnavailable, SQLAlchemyError):
        raise HTTPException(503, UNAVAILABLE, headers=PRIVATE) from None


@router.put(
    "",
    operation_id="updateAgentProviderSettings",
    summary="Save comment agent provider settings",
    description="Choose the OpenAI model for future comment turns. Omit the API key to keep the "
    "saved key, send null to remove it, or send a string to replace it. "
    "Reasoning effort is medium.",
    responses={**BODY_ERRORS, 503: UNAVAILABLE_RESPONSE},
)
@authenticated
async def update_agent_provider_settings(
    data: AgentProviderUpdate, store: Store
) -> AgentProviderSettings:
    try:
        return await store.update(data)
    except (ProviderSettingsUnavailable, SQLAlchemyError):
        raise HTTPException(503, UNAVAILABLE, headers=PRIVATE) from None


@router.post(
    "/test",
    operation_id="testAgentProviderConnection",
    summary="Test the comment agent provider connection",
    description="Run a bounded synthetic request through the isolated Hermes runtime without "
    "tools or project data. Use a candidate key without saving it, "
    "or omit it to use the saved key.",
    response_model=AgentProviderTestResult,
    responses=BODY_ERRORS,
)
@authenticated
async def test_agent_provider_connection(
    data: AgentProviderTestRequest, store: Store, request: Request
) -> AgentProviderTestResult | Response:
    try:
        snapshot = await store.snapshot_for_test(data)
    except (ProviderSettingsUnavailable, SQLAlchemyError):
        return AgentProviderTestResult(status="runtime_unavailable")

    # FastAPI has consumed the complete body. This is now the only ASGI receiver.
    async def wait_for_disconnect() -> None:
        while (await request.receive())["type"] != "http.disconnect":
            pass

    async with asyncio.TaskGroup() as tasks:
        disconnect = tasks.create_task(wait_for_disconnect())
        probe = tasks.create_task(request.app.state.probe_agent_provider(snapshot))
        done, pending = await asyncio.wait((disconnect, probe), return_when=asyncio.FIRST_COMPLETED)
        for task in pending:
            task.cancel()
        # Exiting the group joins both tasks, including worker cleanup on cancellation.
    if disconnect in done:
        return Response(status_code=499)  # The peer is gone; Uvicorn won't send a response.
    return AgentProviderTestResult(status=probe.result())
