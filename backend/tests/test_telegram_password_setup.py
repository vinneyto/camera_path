import re
from dataclasses import dataclass, field

import pytest
from fastapi import HTTPException

from camera_path.config import Settings
from camera_path.persistence.records import (
    EditorPasswordSetupRecord,
    EditorRecord,
    LinkedIdentityRecord,
    PasswordResetRecord,
)
from camera_path.repositories import ProjectRepository
from camera_path.repositories.auth import EDITOR_ID, AuthRepository
from camera_path.services.api_keys import ApiKeyService, LocalAgentEditorRequired
from camera_path.services.auth import TEMPORARY_PASSWORD_TTL, AuthService
from camera_path.services.password_reset import RESET_COOLDOWN, RESET_TTL, PasswordResetService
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
        return re.search(r"\b[0-9]{8}\b", self.messages[-1]["text"])[0]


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
    clock = [1_800_000_000]
    monkeypatch.setattr(auth, "now", lambda: clock[0])
    try:
        yield auth, PasswordResetService(auth), inbox, clock
    finally:
        await repo.close()


async def deliver(reset, temporary):
    challenge = reset.request()
    await reset.deliver(EMAIL, temporary, challenge, "test")
    return challenge


async def reject_reset(reset, temporary, challenge, code):
    with pytest.raises(HTTPException) as error:
        await reset.complete(challenge, code, temporary, PASSWORD, "test")
    assert error.value.status_code == 400


async def test_resume_setup_and_verify_identity_only_after_both_proofs(setup):
    auth, reset, inbox, clock = setup
    old_temporary = await auth.issue_temporary_password(EMAIL)
    temporary = await auth.issue_temporary_password(
        EMAIL.upper(), telegram_user_id=USER_ID, recover=True
    )
    assert old_temporary != temporary
    await deliver(reset, old_temporary)
    assert inbox.messages == []
    with pytest.raises(HTTPException) as error:
        await auth.login(EMAIL, temporary)
    assert error.value.status_code == 401
    with pytest.raises(LocalAgentEditorRequired):
        await ApiKeyService(auth).issue_local_agent(1000)
    challenge = await deliver(reset, temporary)
    assert inbox.messages[-1]["chat_id"] == USER_ID
    code = inbox.code()

    with pytest.raises(HTTPException) as error:
        await auth.issue_temporary_password(EMAIL, telegram_user_id="42", recover=True)
    assert error.value.status_code == 409
    with pytest.raises(HTTPException) as error:
        await auth.issue_temporary_password("other@example.test", recover=True)
    assert error.value.status_code == 404

    await reject_reset(reset, temporary, challenge, f"{(int(code) + 1) % 10**8:08d}")
    await reject_reset(reset, old_temporary, challenge, code)
    async with auth.repository.sessions() as session:
        assert await session.get(LinkedIdentityRecord, IDENTITY) is None
        record = await session.get(PasswordResetRecord, EDITOR_ID)
        assert record.attempts == 2
        assert record.challenge_digest != challenge and record.code_digest != code

    await reset.complete(challenge, code, temporary, PASSWORD, "test")
    await reject_reset(reset, temporary, challenge, code)
    async with auth.repository.sessions() as session:
        identity = await session.get(LinkedIdentityRecord, IDENTITY)
        assert identity.external_user_id == identity.private_chat_id == USER_ID
        assert identity.verified_at == clock[0]
        assert await session.get(EditorPasswordSetupRecord, EDITOR_ID) is None
        editor = await session.get(EditorRecord, EDITOR_ID)
        assert editor.temporary_password_expires_at is None
    with pytest.raises(HTTPException) as error:
        await auth.create_editor(EMAIL, "another fixture password")
    assert error.value.status_code == 409
    with pytest.raises(HTTPException) as error:
        await auth.login(EMAIL, temporary)
    assert error.value.status_code == 401


async def test_expired_temporary_password_requires_explicit_reissue(setup):
    auth, reset, inbox, clock = setup
    temporary = await auth.issue_temporary_password(EMAIL, telegram_user_id=USER_ID)
    clock[0] += TEMPORARY_PASSWORD_TTL - 1
    challenge = await deliver(reset, temporary)
    code = inbox.code()
    clock[0] += 1
    await reject_reset(reset, temporary, challenge, code)
    await deliver(reset, temporary)
    assert len(inbox.messages) == 1
    replacement = await auth.issue_temporary_password(EMAIL, recover=True)
    await reject_reset(reset, replacement, challenge, code)
    new_challenge = await deliver(reset, replacement)
    assert len(inbox.messages) == 2
    await reset.complete(new_challenge, inbox.code(), replacement, PASSWORD, "test")


async def test_recovery_keeps_verified_factor_and_revokes_local_agent_credentials(setup):
    auth, reset, inbox, _ = setup
    temporary = await auth.issue_temporary_password(EMAIL, telegram_user_id=USER_ID)
    challenge = await deliver(reset, temporary)
    await reset.complete(challenge, inbox.code(), temporary, PASSWORD, "test")
    keys = ApiKeyService(auth)
    old_key = await keys.issue_local_agent(1000)
    await keys.principal(old_key, "agent")

    recovery_password = await auth.issue_temporary_password(EMAIL, recover=True)
    with pytest.raises(HTTPException) as error:
        await keys.principal(old_key, "agent")
    assert error.value.status_code == 401
    with pytest.raises(LocalAgentEditorRequired):
        await keys.issue_local_agent(1000)
    async with auth.repository.sessions() as session:
        identity = await session.get(LinkedIdentityRecord, IDENTITY)
        assert identity.private_chat_id == USER_ID

    challenge = await deliver(reset, recovery_password)
    await reset.complete(challenge, inbox.code(), recovery_password, PASSWORD, "test")
    replacement_key = await keys.issue_local_agent(1000)
    assert replacement_key != old_key
    await keys.principal(replacement_key, "agent")
    await auth.delete_editor(EMAIL)
    with pytest.raises(HTTPException) as error:
        await keys.principal(replacement_key, "agent")
    assert error.value.status_code == 401
    async with auth.repository.sessions() as session:
        assert await session.get(LinkedIdentityRecord, IDENTITY) is None
    with pytest.raises(HTTPException, match="requires a temporary password") as error:
        await auth.create_editor(EMAIL, "fixture permanent password")
    assert error.value.status_code == 409
    temporary = await auth.issue_temporary_password(EMAIL, telegram_user_id=USER_ID)
    assert temporary != recovery_password


@pytest.mark.parametrize(("chat_type", "chat_id"), [("group", USER_ID), ("private", "42")])
async def test_setup_does_not_send_otp_to_other_or_nonprivate_chats(setup, chat_type, chat_id):
    auth, reset, inbox, clock = setup
    temporary = await auth.issue_temporary_password(EMAIL, telegram_user_id=USER_ID)
    inbox.chat_type, inbox.chat_id = chat_type, chat_id
    await deliver(reset, temporary)
    assert inbox.messages == []
    inbox.chat_type, inbox.chat_id = "private", USER_ID
    await deliver(reset, temporary)
    assert inbox.messages == []
    clock[0] += RESET_COOLDOWN
    await deliver(reset, temporary)
    assert len(inbox.messages) == 1


@pytest.mark.parametrize("changed", ["bot", "recipient", "credential"])
async def test_setup_code_rejects_changed_binding(setup, changed):
    auth, reset, inbox, _ = setup
    temporary = await auth.issue_temporary_password(EMAIL, telegram_user_id=USER_ID)
    challenge = await deliver(reset, temporary)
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
    await reject_reset(reset, temporary, challenge, inbox.code())
    async with auth.repository.sessions() as session:
        assert await session.get(LinkedIdentityRecord, IDENTITY) is None


async def test_telegram_setup_enforces_attempt_budget_and_expiry(setup):
    auth, reset, inbox, clock = setup
    temporary = await auth.issue_temporary_password(EMAIL, telegram_user_id=USER_ID)
    challenge = await deliver(reset, temporary)
    code = inbox.code()
    for _ in range(5):
        await reject_reset(reset, temporary, challenge, f"{(int(code) + 1) % 10**8:08d}")
    await reject_reset(reset, temporary, challenge, code)

    clock[0] += RESET_COOLDOWN
    challenge = await deliver(PasswordResetService(auth), temporary)
    clock[0] += RESET_TTL
    await reject_reset(reset, temporary, challenge, inbox.code())


@pytest.mark.parametrize("value", ["0", "-12", "@person", "001", str(2**52), "８"])
def test_invalid_initial_telegram_destinations(value):
    with pytest.raises(ValueError):
        validate_user_id(value)
