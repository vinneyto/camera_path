import asyncio
import socket
import stat
import struct
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi import HTTPException

from camera_path.agent_key_bootstrap import _write_key
from camera_path.agent_key_issuer import _reply
from camera_path.config import Settings
from camera_path.repositories import ProjectRepository
from camera_path.repositories.auth import AuthRepository
from camera_path.services.api_keys import (
    API_KEY_TTL,
    ApiKeyCreate,
    ApiKeyService,
    LocalAgentEditorRequired,
)
from camera_path.services.auth import AuthService


@pytest.mark.parametrize("allow_destructive", [False, True])
async def test_issuer_uses_kernel_uid_and_a_fixed_request(allow_destructive):
    if not hasattr(socket, "SO_PEERCRED"):
        pytest.skip("Linux peer credentials")
    connection = Mock()
    writer = Mock()
    writer.get_extra_info.return_value = connection
    keys = Mock()
    keys.issue_local_agent = AsyncMock(return_value="cpkey_" + "a" * 43)

    async def request(uid, data):
        connection.getsockopt.return_value = struct.pack("=iII", 10, uid, 10)
        reader = asyncio.StreamReader()
        reader.feed_data(data)
        return await _reply(
            reader, writer, agent_uid=1000, keys=keys, allow_destructive=allow_destructive
        )

    assert await request(1001, b"issue\n") == b"denied\n"
    assert await request(1000, b"issue worker\n") == b"invalid-request\n"
    assert await request(1000, b"issue uid=1001\n") == b"invalid-request\n"
    assert await request(1000, b"issue allow_destructive=true\n") == b"invalid-request\n"
    assert await request(1000, b"issue\n") == b"ok cpkey_" + b"a" * 43 + b"\n"
    keys.issue_local_agent.assert_awaited_once_with(1000, allow_destructive=allow_destructive)
    connection.getsockopt.assert_called_with(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)


def test_bootstrap_writes_once_and_keeps_file_when_rotation_fails(tmp_path, monkeypatch, capsys):
    key_file = tmp_path / "agent" / "agent.key"
    request = Mock(side_effect=[b"cpkey_" + b"a" * 43, OSError, b"cpkey_" + b"b" * 43])
    monkeypatch.setattr("camera_path.agent_key_bootstrap._request_key", request)
    socket_path = tmp_path / "issuer.sock"
    _write_key(socket_path, key_file, rotate=False)
    _write_key(socket_path, key_file, rotate=False)
    assert request.call_count == 1
    with pytest.raises(OSError):
        _write_key(socket_path, key_file, rotate=True)
    assert key_file.read_bytes() == b"cpkey_" + b"a" * 43 + b"\n"
    _write_key(socket_path, key_file, rotate=True)
    assert key_file.read_bytes() == b"cpkey_" + b"b" * 43 + b"\n"
    assert stat.S_IMODE(key_file.stat().st_mode) == 0o600
    assert not list(key_file.parent.glob(".agent-key-*"))
    assert capsys.readouterr().out == ""


async def test_parallel_issuance_rotates_only_the_managed_agent_key(tmp_path):
    repo = ProjectRepository(f"sqlite+aiosqlite:///{tmp_path / 'agent.sqlite3'}")
    try:
        await repo.initialize()
        auth = AuthService(
            AuthRepository(repo.session_factory),
            Settings(
                _env_file=None,
                auth_second_factor="off",
                jwt_secret="synthetic-test-signing-secret-at-least-32-bytes",
            ),
        )
        keys = ApiKeyService(auth)
        with pytest.raises(LocalAgentEditorRequired):
            await keys.issue_local_agent(1000)
        await auth.create_editor("editor@example.test", "fixtures only")
        session = await auth.login("editor@example.test", "fixtures only")
        editor_token = session["access_token"]
        independent = await keys.issue(editor_token, ApiKeyCreate(name="Manual key", role="agent"))

        tokens = await asyncio.gather(*[keys.issue_local_agent(1000) for _ in range(3)])
        listed = await keys.list()
        managed = next(row for row in listed if row.id != independent.id)
        assert len(listed) == 2 and managed.role == "agent"
        results = await asyncio.gather(
            *[keys.principal(token, "agent") for token in tokens], return_exceptions=True
        )
        assert results.count(str(managed.id)) == 1
        assert sum(isinstance(item, HTTPException) for item in results) == 2
        assert await keys.principal(independent.api_key, "agent") == str(independent.id)
        await keys.revoke(editor_token, managed.id)
        with pytest.raises(HTTPException):
            await keys.principal(tokens[results.index(str(managed.id))], "agent")
    finally:
        await repo.close()


async def test_local_destructive_grant_is_uid_scoped_and_preserves_key_metadata(tmp_path):
    repo = ProjectRepository(f"sqlite+aiosqlite:///{tmp_path / 'agent.sqlite3'}")
    try:
        await repo.initialize()
        auth = AuthService(
            AuthRepository(repo.session_factory),
            Settings(
                _env_file=None,
                auth_second_factor="off",
                jwt_secret="synthetic-test-signing-secret-at-least-32-bytes",
            ),
        )
        keys = ApiKeyService(auth)
        await auth.create_editor("editor@example.test", "fixtures only")
        editor_token = (await auth.login("editor@example.test", "fixtures only"))["access_token"]
        manual = await keys.issue(
            editor_token, ApiKeyCreate(name="Manual", role="agent", allow_destructive=True)
        )
        other_uid = await keys.issue_local_agent(1001, allow_destructive=True)
        standard = await keys.issue_local_agent(1000)
        assert not await keys.agent_allows_destructive(standard)

        granted = await keys.issue_local_agent(1000, allow_destructive=True)
        assert await keys.agent_allows_destructive(granted)
        with pytest.raises(HTTPException) as revoked:
            await keys.principal(standard, "agent")
        assert revoked.value.status_code == 401
        key_id = await keys.principal(granted, "agent")
        before = next(key for key in await keys.list() if str(key.id) == key_id)
        assert before.name == "Local agent (UID 1000)"
        assert before.role == "agent" and before.allow_destructive
        assert before.expires_at - before.created_at == API_KEY_TTL

        await keys.remove_local_agent_destructive_permission(1000)
        after = next(key for key in await keys.list() if str(key.id) == key_id)
        assert after == before.model_copy(update={"allow_destructive": False})
        assert not await keys.agent_allows_destructive(granted)
        assert await keys.agent_allows_destructive(other_uid)
        assert await keys.agent_allows_destructive(manual.api_key)

        await keys.revoke(editor_token, after.id)
        with pytest.raises(HTTPException) as revoked:
            await keys.principal(granted, "agent")
        assert revoked.value.status_code == 401
    finally:
        await repo.close()
