import hmac
import re
from json import JSONDecodeError
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field, SecretStr, ValidationError

from camera_path.routers.auth import (
    AuthServiceDep,
    ChallengeResponse,
    Credentials,
    VerifyRequest,
    request_source,
)
from camera_path.services.telegram_enrollment import (
    ENROLLMENT_TTL,
    TOKEN_PATTERN,
    PrivateStart,
    TelegramEnrollment,
)


def get_enrollment(request: Request) -> TelegramEnrollment:
    return request.app.state.telegram_enrollment


EnrollmentDep = Annotated[TelegramEnrollment, Depends(get_enrollment)]


async def editor_principal(auth: AuthServiceDep, credentials: Credentials) -> tuple[str, str]:
    return await auth.principal(credentials.credentials if credentials else None)


EditorPrincipal = Annotated[tuple[str, str], Depends(editor_principal)]


class TelegramLinkProfile(BaseModel):
    external_user_id: str
    username: str | None
    verified_at: int


class TelegramLinkStatus(BaseModel):
    available: bool
    can_unlink: bool
    identity: TelegramLinkProfile | None


class TelegramPasswordRequest(BaseModel):
    password: SecretStr = Field(min_length=1, max_length=1024)


class TelegramLinkResponse(BaseModel):
    token: str
    url: str
    expires_in: int


class TelegramConfirmRequest(BaseModel):
    token: SecretStr = Field(min_length=43, max_length=43)
    code: SecretStr = Field(min_length=6, max_length=6)


class TelegramUser(BaseModel):
    id: int = Field(strict=True, gt=0, lt=2**63)
    is_bot: Literal[False]
    username: str | None = Field(default=None, max_length=32, pattern=r"^[A-Za-z0-9_]+$")


class TelegramChat(BaseModel):
    id: int = Field(strict=True, gt=0, lt=2**63)
    type: Literal["private"]


class TelegramMessage(BaseModel):
    sender: TelegramUser = Field(alias="from")
    chat: TelegramChat
    text: str = Field(min_length=1, max_length=100)


class TelegramUpdate(BaseModel):
    message: TelegramMessage


router = APIRouter(prefix="/auth/telegram", tags=["Auth"])


@router.get("", operation_id="getTelegramLink")
async def get_link(editor: EditorPrincipal, enrollment: EnrollmentDep) -> TelegramLinkStatus:
    """Read whether the authenticated editor has linked Telegram and can manage it."""
    identity = await enrollment.identity()
    return TelegramLinkStatus(
        available=enrollment.available,
        can_unlink=enrollment.can_unlink,
        identity=TelegramLinkProfile.model_validate(identity, from_attributes=True)
        if identity
        else None,
    )


@router.post("/challenge", operation_id="challengeTelegramChange")
async def challenge(
    data: TelegramPasswordRequest,
    editor: EditorPrincipal,
    auth: AuthServiceDep,
    enrollment: EnrollmentDep,
    request: Request,
) -> ChallengeResponse:
    """Confirm the editor password and send a session-bound second-factor challenge."""
    if not enrollment.available:
        raise HTTPException(409, "Telegram account linking is unavailable")
    username, session_id = editor
    return ChallengeResponse(
        **await auth.login(
            username,
            data.password.get_secret_value(),
            request_source(request),
            session_id=session_id,
        )
    )


@router.post("/link", operation_id="beginTelegramLink")
async def begin_link(
    data: VerifyRequest, editor: EditorPrincipal, enrollment: EnrollmentDep, request: Request
) -> TelegramLinkResponse:
    """Verify the current factor and start linking a private Telegram chat."""
    token = await enrollment.start(
        editor[1], data.challenge_id, data.code.get_secret_value(), request_source(request)
    )
    assert token is not None
    return TelegramLinkResponse(
        token=token, url=enrollment.link_url(token), expires_in=ENROLLMENT_TTL
    )


@router.post("/confirm", operation_id="confirmTelegramLink")
async def confirm(
    data: TelegramConfirmRequest,
    editor: EditorPrincipal,
    enrollment: EnrollmentDep,
    request: Request,
) -> TelegramLinkProfile:
    """Confirm the linking code from Telegram in the session that started enrollment."""
    if not enrollment.available:
        raise HTTPException(409, "Telegram account linking is unavailable")
    await enrollment.auth.throttle("telegram-confirm", request_source(request))
    identity = await enrollment.complete(
        data.token.get_secret_value(), data.code.get_secret_value(), editor[1]
    )
    return TelegramLinkProfile.model_validate(identity, from_attributes=True)


@router.post("/unlink", status_code=204, operation_id="unlinkTelegram")
async def unlink(
    data: VerifyRequest, editor: EditorPrincipal, enrollment: EnrollmentDep, request: Request
) -> None:
    """Remove the Telegram link after current-factor confirmation in email mode."""
    await enrollment.start(
        editor[1],
        data.challenge_id,
        data.code.get_secret_value(),
        request_source(request),
        unlink=True,
    )


@router.post("/webhook", status_code=204, include_in_schema=False)
async def webhook(request: Request, enrollment: EnrollmentDep) -> None:
    bot = enrollment.bot
    secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token", "")
    if bot is None or not hmac.compare_digest(secret.encode(), bot.webhook_secret.encode()):
        raise HTTPException(403, "Invalid Telegram webhook credentials")
    try:
        update = TelegramUpdate.model_validate(await request.json())
    except (JSONDecodeError, UnicodeDecodeError, ValidationError):
        return
    message = update.message
    match = re.fullmatch(rf"/start ({TOKEN_PATTERN})", message.text)
    if match:
        await enrollment.receive_start(
            PrivateStart(
                match[1], str(message.sender.id), str(message.chat.id), message.sender.username
            )
        )
