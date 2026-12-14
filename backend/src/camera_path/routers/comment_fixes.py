"""Private receiver transport; no editor/agent credentials are accepted here."""

import hashlib
import hmac
import re
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response

from camera_path.routers.auth import Credentials
from camera_path.routers.comment_pins import ThreadRevision, Threads, protect_comment_queries
from camera_path.routers.contract import set_revision_etag
from camera_path.services.comment_fixes import (
    CommentFixes,
    FixClaim,
    FixClaimInput,
    FixDispositionInput,
    FixEventInput,
    FixOperationInput,
    FixOperationReceipt,
    FixWork,
)
from camera_path.services.comment_threads import CommentFixRequest, CommentThread

router = APIRouter(
    prefix="/internal/comment-fixes/projects/{project_id}",
    include_in_schema=False,
    dependencies=[Depends(protect_comment_queries)],
)


async def require_receiver(
    project_id: str, request: Request, credentials: Credentials, response: Response
) -> str:
    response.headers["Cache-Control"] = "private, no-store"
    token = credentials.credentials if credentials else ""
    if re.fullmatch(r"cpfix_[A-Za-z0-9_-]{43}", token):
        digest = hashlib.sha256(token.encode()).hexdigest()
        for receiver_id, receiver in request.app.state.comment_receivers.items():
            if hmac.compare_digest(digest, receiver.token_sha256):
                if receiver.project_id != project_id:
                    raise HTTPException(403, "Receiver is not authorized for this project")
                return receiver_id
    raise HTTPException(
        401, "Valid comment receiver bearer required", {"WWW-Authenticate": "Bearer"}
    )


def get_service(request: Request) -> CommentFixes:
    return request.app.state.comment_fixes


Receiver = Annotated[str, Depends(require_receiver)]
Fixes = Annotated[CommentFixes, Depends(get_service)]


@router.get("/threads/{pin_id}")
async def read_receiver_thread(
    project_id: str, pin_id: str, response: Response, threads: Threads, _receiver: Receiver
) -> CommentThread:
    try:
        thread, revision = await threads.get(project_id, pin_id)
    except KeyError as error:
        raise HTTPException(404, "Comment pin not found") from error
    set_revision_etag(response, revision)
    return thread


@router.get("/requests")
async def list_queued_fixes(project_id: str, fixes: Fixes, _receiver: Receiver) -> list[str]:
    return await fixes.poll(project_id)


@router.get("/held")
async def list_held_fixes(
    project_id: str, fixes: Fixes, receiver: Receiver, after: UUID | None = None
) -> list[str]:
    return await fixes.held(project_id, receiver, str(after) if after is not None else None)


@router.get("/requests/{request_id}")
async def get_claimed_fix(
    project_id: str, request_id: str, fixes: Fixes, receiver: Receiver
) -> FixWork:
    try:
        return await fixes.get(project_id, request_id, receiver)
    except KeyError as error:
        raise HTTPException(404, "Fix request not found") from error


@router.post("/requests/{request_id}/claim")
async def claim_fix(
    project_id: str, request_id: str, data: FixClaimInput, fixes: Fixes, receiver: Receiver
) -> FixClaim:
    try:
        return await fixes.claim(project_id, request_id, receiver, data)
    except KeyError as error:
        raise HTTPException(404, "Fix request not found") from error


@router.post("/requests/{request_id}/events")
async def report_fix(
    project_id: str, request_id: str, data: FixEventInput, fixes: Fixes, receiver: Receiver
) -> CommentFixRequest:
    try:
        return await fixes.report(project_id, request_id, receiver, data)
    except KeyError as error:
        raise HTTPException(404, "Fix request not found") from error


@router.post("/requests/{request_id}/operation")
async def run_fix_operation(
    project_id: str,
    request_id: str,
    data: FixOperationInput,
    fixes: Fixes,
    receiver: Receiver,
    revision: ThreadRevision,
    token: Annotated[str, Header(alias="X-Comment-Fix-Grant")] = "",
) -> FixOperationReceipt:
    try:
        return await fixes.operate(project_id, request_id, receiver, data, token, revision)
    except KeyError as error:
        raise HTTPException(404, "Fix request or scene object not found") from error


@router.post("/requests/{request_id}/disposition")
async def dispose_fix(
    project_id: str, request_id: str, data: FixDispositionInput, fixes: Fixes, receiver: Receiver
) -> CommentFixRequest:
    try:
        return await fixes.report(project_id, request_id, receiver, data)
    except KeyError as error:
        raise HTTPException(404, "Fix request not found") from error
