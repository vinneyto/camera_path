import re
from dataclasses import dataclass, field
from time import time

import pytest
from fastapi import HTTPException

from camera_path.config import Settings
from camera_path.persistence.records import (
    AuthChallengeRecord,
    EditorPasswordSetupRecord,
    EditorRecord,
    LinkedIdentityRecord,
)
from camera_path.repositories import ProjectRepository
from camera_path.repositories.auth import EDITOR_ID, AuthRepository
from camera_path.services.api_keys import ApiKeyService, LocalAgentEditorRequired
from camera_path.services.auth import TEMPORARY_PASSWORD_TTL, AuthService
from camera_path.services.telegram_bot import TelegramBot, TelegramSecondFactor, validate_user_id

EMAIL = "editor@example.test"
USER_ID = "4398046511105"
PASSWORD = "browser-chosen-test-password"
IDENTITY = (EDITOR_ID, "telegram")


@dataclass
class Inbox:
    chat_type: str = "private"
    chat_id: str = USER_ID
    messages: list[dict] = field(default_factory=list)

    async def post(self, method, payload):
        if method == "getChat":
            assert payload == {"chat_id": USER_ID}
            return {"type": self.chat_type, "id": int(self.chat_id)}
        assert method == "sendMessage"
        self.messages.append(payload)

    def code(self):
        return re.search(r"\b[0-9]{6}\b", self.messages[-1]["text"])[0]


@pytest.fixture
async def setup(tmp_path, monkeypatch):
    settings = Settings(
        _env_file=None,
        jwt_secret="synthetic-signing-secret-for-password-setup",
        auth_second_factor="telegram",
        auth_telegram_transport="polling",
        auth_telegram_bot_username="CameraPathTestBot",
        auth_telegram_bot_token="123456:synthetic_token_used_for_testing",
    )
    repo = ProjectRepository(f"sqlite+aiosqlite:///{tmp_path / 'setup.sqlite3'}")
    await repo.initialize()
    bot = TelegramBot.from_settings(settings)
    assert bot
    inbox = Inbox()
    monkeypatch.setattr(bot, "_post", inbox.post)
    auth = AuthService(AuthRepository(repo.session_factory), settings, TelegramSecondFactor(bot))
    clock = [int(time())]
    monkeypatch.setattr(auth, "now", lambda: clock[0])
    try:
        yield auth, inbox, clock
    finally:
        await repo.close()


async def sign_in(auth, inbox, password):
    result = await auth.login(EMAIL, password)
    return (await auth.verify(result["challenge_id"], inbox.code(), "test"))["access_token"]


async def reject_code(auth, challenge, code):
    with pytest.raises(HTTPException) as error:
        await auth.verify(challenge, code, "test")
    assert error.value.status_code == 401


async def test_temporary_login_verifies_telegram_then_allows_optional_password_change(setup):
    auth, inbox, _ = setup
    with pytest.raises(HTTPException, match="--telegram-user-id"):
        await auth.issue_temporary_password(EMAIL)
    temporary = await auth.issue_temporary_password(EMAIL, telegram_user_id=USER_ID)

    with pytest.raises(LocalAgentEditorRequired):
        await ApiKeyService(auth).issue_local_agent(1000)
    result = await auth.login(EMAIL, temporary)
    assert "access_token" not in result and result["delivery_channel"] == "telegram"
    challenge = result["challenge_id"]
    assert inbox.messages[-1]["chat_id"] == USER_ID
    async with auth.repository.sessions() as session:
        assert await session.get(LinkedIdentityRecord, IDENTITY) is None
        record = await session.get(AuthChallengeRecord, challenge)
        assert record.telegram_setup_binding and record.delivered

    code = inbox.code()
    await reject_code(auth, challenge, f"{(int(code) + 1) % 10**6:06d}")
    token = (await auth.verify(challenge, code, "test"))["access_token"]
    await reject_code(auth, challenge, code)
    assert (await auth.principal(token))[0] == EMAIL
    async with auth.repository.sessions() as session:
        identity = await session.get(LinkedIdentityRecord, IDENTITY)
        assert identity.external_user_id == identity.private_chat_id == USER_ID
        editor = await session.get(EditorRecord, EDITOR_ID)
        assert editor.temporary_password_expires_at is not None
        assert await session.get(EditorPasswordSetupRecord, EDITOR_ID) is None

    token = await sign_in(auth, inbox, temporary)
    delivered = len(inbox.messages)
    with pytest.raises(HTTPException, match="Current password did not match"):
        await auth.change_password(token, "wrong", PASSWORD, "test")
    result = await auth.change_password(token, temporary, PASSWORD, "test")
    assert len(inbox.messages) == delivered
    assert (await auth.principal(result["access_token"]))[0] == EMAIL
    with pytest.raises(HTTPException):
        await auth.principal(token)
    with pytest.raises(HTTPException):
        await auth.login(EMAIL, temporary)
    assert await sign_in(auth, inbox, PASSWORD)


async def test_expired_temporary_password_and_pending_login_require_reissue(setup):
    auth, inbox, clock = setup
    temporary = await auth.issue_temporary_password(EMAIL, telegram_user_id=USER_ID)
    clock[0] += TEMPORARY_PASSWORD_TTL - 1
    result = await auth.login(EMAIL, temporary)
    code = inbox.code()
    clock[0] += 1
    await reject_code(auth, result["challenge_id"], code)
    with pytest.raises(HTTPException) as error:
        await auth.login(EMAIL, temporary)
    assert error.value.status_code == 401
    assert len(inbox.messages) == 1
    replacement = await auth.issue_temporary_password(EMAIL, recover=True)
    await reject_code(auth, result["challenge_id"], code)
    assert await sign_in(auth, inbox, replacement)


async def test_recovery_keeps_verified_factor_and_revokes_local_agent_credentials(setup):
    auth, inbox, _ = setup
    temporary = await auth.issue_temporary_password(EMAIL, telegram_user_id=USER_ID)
    token = await sign_in(auth, inbox, temporary)
    await auth.change_password(token, temporary, PASSWORD, "test")
    keys = ApiKeyService(auth)
    old_key = await keys.issue_local_agent(1000)
    await keys.principal(old_key, "agent")
    recovery_password = await auth.issue_temporary_password(EMAIL, recover=True)
    with pytest.raises(HTTPException):
        await keys.principal(old_key, "agent")
    async with auth.repository.sessions() as session:
        identity = await session.get(LinkedIdentityRecord, IDENTITY)
        assert identity.private_chat_id == USER_ID

    token = await sign_in(auth, inbox, recovery_password)
    await auth.change_password(token, recovery_password, PASSWORD, "test")
    replacement_key = await keys.issue_local_agent(1000)
    await auth.delete_editor(EMAIL)
    with pytest.raises(HTTPException):
        await keys.principal(replacement_key, "agent")
    async with auth.repository.sessions() as session:
        assert await session.get(LinkedIdentityRecord, IDENTITY) is None
    with pytest.raises(HTTPException, match="requires a temporary password"):
        await auth.create_editor(EMAIL, PASSWORD)


@pytest.mark.parametrize(("chat_type", "chat_id"), [("group", USER_ID), ("private", "42")])
async def test_setup_does_not_send_otp_to_other_or_nonprivate_chats(setup, chat_type, chat_id):
    auth, inbox, _ = setup
    temporary = await auth.issue_temporary_password(EMAIL, telegram_user_id=USER_ID)
    inbox.chat_type, inbox.chat_id = chat_type, chat_id
    with pytest.raises(HTTPException) as error:
        await auth.login(EMAIL, temporary)
    assert error.value.status_code == 503
    assert inbox.messages == []
    inbox.chat_type, inbox.chat_id = "private", USER_ID
    assert await sign_in(auth, inbox, temporary)


@pytest.mark.parametrize("changed", ["bot", "recipient", "credential"])
async def test_setup_code_rejects_changed_binding(setup, changed):
    auth, inbox, _ = setup
    temporary = await auth.issue_temporary_password(EMAIL, telegram_user_id=USER_ID)
    result = await auth.login(EMAIL, temporary)
    if changed == "bot":
        auth.factor.bot.token = "987654:other_synthetic_bot_token"
    else:
        async with auth.repository.sessions.begin() as session:
            if changed == "recipient":
                pending = await session.get(EditorPasswordSetupRecord, EDITOR_ID)
                pending.telegram_user_id = "42"
            else:
                editor = await auth.repository.editor(session)
                editor.credential_version = "new-version"
    await reject_code(auth, result["challenge_id"], inbox.code())
    async with auth.repository.sessions() as session:
        assert await session.get(LinkedIdentityRecord, IDENTITY) is None


async def test_initial_sign_in_resend_stays_bound_to_telegram_recipient(setup):
    auth, inbox, clock = setup
    temporary = await auth.issue_temporary_password(EMAIL, telegram_user_id=USER_ID)
    result = await auth.login(EMAIL, temporary)
    challenge = result["challenge_id"]
    clock[0] += 60
    await auth.resend(challenge, "test")
    assert len(inbox.messages) == 2
    assert {message["chat_id"] for message in inbox.messages} == {USER_ID}
    assert "access_token" in await auth.verify(challenge, inbox.code(), "test")


@pytest.mark.parametrize("value", ["0", "-12", "@person", "001", str(2**52), "８"])
def test_invalid_initial_telegram_destinations(value):
    with pytest.raises(ValueError):
        validate_user_id(value)
