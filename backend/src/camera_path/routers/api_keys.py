"""API key management for the signed-in editor."""

from uuid import UUID

from fastapi import APIRouter, Request, Response

from camera_path.routers.auth import AuthenticatedRoute, Credentials, authenticated
from camera_path.services.api_keys import ApiKeyCreate, ApiKeyIssued, ApiKeySummary

router = APIRouter(
    prefix="/auth/api-keys",
    tags=["API keys"],
    route_class=AuthenticatedRoute,
    responses={401: {"description": "Valid editor JWT required."}},
)


@router.get("", operation_id="listApiKeys")
@authenticated
async def list_keys(request: Request, response: Response) -> list[ApiKeySummary]:
    """List API key metadata for the current editor."""
    response.headers["Cache-Control"] = "no-store"
    return await request.app.state.api_key_service.list()


@router.post("", status_code=201, operation_id="createApiKey")
async def create_key(
    data: ApiKeyCreate, request: Request, response: Response, credentials: Credentials
) -> ApiKeyIssued:
    """Issue a scoped API key and return its value once."""
    response.headers["Cache-Control"] = "no-store"
    token = credentials.credentials if credentials else None
    return await request.app.state.api_key_service.issue(token, data)


@router.delete("/{key_id}", status_code=204, operation_id="revokeApiKey")
async def revoke_key(key_id: UUID, request: Request, credentials: Credentials) -> None:
    """Revoke a key issued by the current editor."""
    token = credentials.credentials if credentials else None
    await request.app.state.api_key_service.revoke(token, key_id)
