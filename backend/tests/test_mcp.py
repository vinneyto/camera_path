import asyncio
import json
import os
import stat
import sys
from contextlib import asynccontextmanager
from dataclasses import replace
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import AsyncMock

import httpx
import pytest
from conftest import create_editor_app
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

from camera_path.agent import command_executor
from camera_path.agent.command_registry import COMMANDS
from camera_path.config import Settings
from camera_path.mcp_credentials import McpCredentials
from camera_path.mcp_server import create_mcp_app
from camera_path.persistence.records import McpKeyRecord
from camera_path.services import base, scene_objects


@pytest.fixture
async def project_with_mcp(tmp_path):
    database_url = f"sqlite+aiosqlite:///{tmp_path / 'mcp.sqlite3'}"
    public = create_editor_app(
        Settings(_env_file=None, database_url=database_url, library_directory=tmp_path / "library")
    )
    repository = public.state.project_repository
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=public), base_url="http://public"
    ) as rest:
        created = await rest.post("/api/v1/projects", json={"name": "Scene"})
        assert created.status_code == 201
        project_id = created.json()["id"]
        primitive = await rest.post(
            f"/api/v1/projects/{project_id}/scene-objects",
            json={"primitive": '{"type":"cube"}', "position": [1, 2, 3]},
            headers={"If-Match": created.headers["etag"]},
        )
        assert primitive.status_code == 201
        scene_url = f"/api/v1/projects/{project_id}/scene-objects"
        renamed = await rest.patch(
            f"{scene_url}/{primitive.json()['id']}",
            json={"name": "Target %"},
            headers={"If-Match": primitive.headers["etag"]},
        )
        assert renamed.status_code == 200
        second = await rest.post(
            scene_url,
            json={"primitive": '{"type":"cube"}'},
            headers={"If-Match": renamed.headers["etag"]},
        )
        assert second.status_code == 201
        duplicate = await rest.patch(
            f"{scene_url}/{second.json()['id']}",
            json={"name": "Target %"},
            headers={"If-Match": second.headers["etag"]},
        )
        assert duplicate.status_code == 200
        await public.state.chat_service.save_user_message(project_id, "message", "Private message")
        other = await rest.post("/api/v1/projects", json={"name": "Other project"})
        assert other.status_code == 201
        other_primitive = await rest.post(
            f"/api/v1/projects/{other.json()['id']}/scene-objects",
            json={"primitive": '{"type":"cube"}'},
            headers={"If-Match": other.headers["etag"]},
        )
        assert other_primitive.status_code == 201
        public.dependency_overrides.clear()
        keys = McpCredentials(repository.session_factory)
        try:
            yield rest, database_url, keys, project_id, other.json()["id"], primitive.json()["id"]
        finally:
            await repository.close()


@asynccontextmanager
async def mcp_client(transport, token):
    async with (
        httpx.AsyncClient(
            transport=transport,
            base_url="http://localhost",
            headers={"Authorization": f"Bearer {token}"},
        ) as http,
        streamable_http_client(str(http.base_url.join("/mcp")), http_client=http) as (
            incoming,
            outgoing,
            session_id,
        ),
        ClientSession(incoming, outgoing) as client,
    ):
        await client.initialize()
        assert session_id() is None
        yield client, http


async def test_mcp_uses_the_shared_handlers_and_edits_the_scene(project_with_mcp, monkeypatch):
    rest, database_url, keys, project, _, primitive = project_with_mcp
    private = create_mcp_app(database_url)
    writer = await keys.issue(project, "fixture-mcp-client", can_write=True)
    handler = COMMANDS["set_default_speed"].handler
    dispatch = AsyncMock(wraps=handler)
    monkeypatch.setattr(
        command_executor,
        "COMMANDS",
        {
            **COMMANDS,
            "set_default_speed": replace(COMMANDS["set_default_speed"], handler=dispatch),
        },
    )
    assert (await rest.post("/mcp")).status_code == 404
    assert (await rest.post("/api/v1/mcp")).status_code == 404
    assert (await rest.get(f"/api/v1/projects/{project}/scene-objects")).status_code == 200
    async with (
        private.router.lifespan_context(private),
        mcp_client(httpx.ASGITransport(app=private), writer.token) as (client, _),
    ):
        tools = {item.name: item for item in (await client.list_tools()).tools}
        assert set(tools) == {"get_project_state", "set_default_speed"}
        assert (
            tools["set_default_speed"].inputSchema["properties"]["speed"]
            == (COMMANDS["set_default_speed"].input_schema["properties"]["speed"])
        )
        original = await client.call_tool("get_project_state", {"project_id": project})
        assert original.isError is False
        snapshot = original.structuredContent
        assert snapshot["scene_objects"][0]["id"] == primitive
        assert snapshot["scene_objects"][0]["primitive"]["type"] == "cube"
        assert snapshot["scene_objects"][0]["position"] == [1, 2, 3]
        assert "Private message" not in original.content[0].text

        arguments = {
            "project_id": project,
            "speed": 3.25,
            "expected_revision": snapshot["revision"],
        }
        result = await client.call_tool("set_default_speed", arguments)
        assert result.isError is False
        dispatch.assert_awaited_once()
        assert dispatch.await_args.args[1] == {"speed": 3.25}
        updated = await rest.get(f"/api/v1/projects/{project}/motion")
        assert updated.json()["default_speed"] == 3.25
        assert updated.headers["etag"] == f'"{result.structuredContent["revision"]}"'

        stale = await client.call_tool("set_default_speed", arguments)
        assert stale.isError and stale.structuredContent["code"] == "revision_conflict"
        dispatch.assert_awaited_once()
        restored = await client.call_tool(
            "set_default_speed",
            {
                **arguments,
                "speed": snapshot["motion_profile"]["default_speed"],
                "expected_revision": result.structuredContent["revision"],
            },
        )
        assert restored.isError is False
        assert (await rest.get(f"/api/v1/projects/{project}/motion")).json()["default_speed"] == 1


async def test_mcp_authorizes_calls_and_revokes_keys_independently(project_with_mcp):
    rest, database_url, keys, project, other, _ = project_with_mcp
    private = create_mcp_app(database_url)
    writer = await keys.issue(project, "fixture-mcp-client", can_write=True)
    reader = await keys.issue(project, "camera-path-chat")
    assert writer.token != reader.token
    async with keys.sessions() as store:
        record = await store.get(McpKeyRecord, writer.id)
        assert record.digest != writer.token and len(record.digest) == 64

    args = {"project_id": other, "speed": 5, "expected_revision": 0}
    request = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {"name": "set_default_speed", "arguments": args},
    }
    transport = httpx.ASGITransport(app=private)
    async with httpx.AsyncClient(transport=transport, base_url="http://localhost") as anonymous:
        assert (await anonymous.post("/mcp", json=request)).status_code == 401
        headers = {"Origin": "https://untrusted.example"}
        assert (await anonymous.get("/mcp", headers=headers)).status_code == 403
        assert (
            await anonymous.post(
                "/mcp", json=request, headers={"Authorization": "Bearer cpkey_wrong"}
            )
        ).status_code == 401

    async with private.router.lifespan_context(private):
        async with mcp_client(transport, writer.token) as (client, http):
            for name, arguments in (
                ("get_project_state", {"project_id": other}),
                ("set_default_speed", args),
            ):
                result = await client.call_tool(name, arguments)
                assert result.isError and result.structuredContent["code"] == "forbidden"
            for forbidden in (
                "delete_anchor",
                "submit_job",
                "start_chat_job",
                "create_library_asset",
                "update_scene_object",
                "fetch_url",
            ):
                result = await client.call_tool(forbidden, {"project_id": project})
                assert result.isError and result.structuredContent["code"] == "tool_unavailable"
            valid = await client.call_tool("get_project_state", {"project_id": project})
            revision = valid.structuredContent["revision"]
            for invalid in (
                {"project_id": project, "speed": 5},
                {"project_id": project, "speed": 5, "expected_revision": True},
                {"project_id": project, "speed": -1, "expected_revision": revision},
            ):
                result = await client.call_tool("set_default_speed", invalid)
                assert result.isError and result.structuredContent["code"] == "invalid_arguments"
            await keys.revoke(writer.id)
            assert (await http.post("/mcp", json=request)).status_code == 401

        async with mcp_client(transport, reader.token) as (client, _):
            assert [tool.name for tool in (await client.list_tools()).tools] == [
                "get_project_state"
            ]
            result = await client.call_tool("get_project_state", {"project_id": project})
            assert result.isError is False
            denied = await client.call_tool(
                "set_default_speed", {**args, "project_id": project, "expected_revision": revision}
            )
            assert denied.isError and denied.structuredContent["code"] == "forbidden"
    for project_id in (project, other):
        assert (await rest.get(f"/api/v1/projects/{project_id}/motion")).json()[
            "default_speed"
        ] == 1


@pytest.mark.parametrize("scene_write", [True, False], ids=["scene-object", "legacy-speed"])
async def test_mcp_revocation_before_writer_admission_is_atomic(
    project_with_mcp, monkeypatch, scene_write
):
    rest, database_url, keys, project, _, primitive = project_with_mcp
    grant = {"scene_write": True} if scene_write else {"can_write": True}
    revoked = await keys.issue(project, "revoked", **grant)
    survivor = await keys.issue(project, "still authorized", **grant)
    private = create_mcp_app(database_url)
    transport = httpx.ASGITransport(app=private)
    scene_url = f"/api/v1/projects/{project}/scene-objects"
    motion_url = f"/api/v1/projects/{project}/motion"
    before_scene, before_motion = await rest.get(scene_url), await rest.get(motion_url)
    revision = int(before_scene.headers["etag"].strip('"'))
    args = {"project_id": project, "expected_revision": revision}
    if scene_write:
        name = "update_scene_object"
        args.update(id=primitive, changes={"visible": False})
        service = scene_objects
    else:
        name = "set_default_speed"
        args.update(speed=2.5)
        service = base

    waiting, resume = asyncio.Event(), asyncio.Event()
    advance = service.advance_project_revision

    async def wait_for_revocation(session, project_id, expected):
        # Enter only after authentication, validation and transaction setup,
        # but before the first write acquires SQLite's writer lock.
        waiting.set()
        await asyncio.wait_for(resume.wait(), timeout=10)
        return await advance(session, project_id, expected)

    monkeypatch.setattr(service, "advance_project_revision", wait_for_revocation)
    async with private.router.lifespan_context(private):
        async with mcp_client(transport, revoked.token) as (client, http):
            pending = asyncio.create_task(client.call_tool(name, args))
            try:
                await asyncio.wait_for(waiting.wait(), timeout=10)
                await keys.revoke(revoked.id)
            finally:
                resume.set()
                result = await asyncio.wait_for(pending, timeout=10)
            assert result.isError and result.structuredContent["code"] == "forbidden", result
            assert (await http.get("/mcp")).status_code == 401

        for url, before in ((scene_url, before_scene), (motion_url, before_motion)):
            after = await rest.get(url)
            assert after.status_code == 200
            assert after.json() == before.json()
            assert after.headers["etag"] == before.headers["etag"]

        # A different key with the same permission must not authorize the revoked
        # request, but it must still be able to make its own subsequent edit.
        async with mcp_client(transport, survivor.token) as (client, _):
            accepted = await client.call_tool(name, args)
            assert not accepted.isError, accepted
            assert accepted.structuredContent["revision"] == revision + 1
        after = await rest.get(scene_url if scene_write else motion_url)
        assert after.headers["etag"] == f'"{revision + 1}"'
        if scene_write:
            assert next(obj for obj in after.json() if obj["id"] == primitive)["visible"] is False
        else:
            assert after.json()["default_speed"] == 2.5


@pytest.mark.skipif(os.name != "posix", reason="the private listener uses POSIX Unix sockets")
async def test_mcp_cli_serves_the_standard_client_over_a_private_socket(tmp_path, project_with_mcp):
    rest, database_url, _, project, _, primitive = project_with_mcp
    environment = {
        "PATH": os.environ["PATH"],
        "CAMERA_PATH_DATABASE_URL": database_url,
        "CAMERA_PATH_AUTH_SECOND_FACTOR": "off",
    }
    cli = [sys.executable, "-m", "camera_path.mcp_cli"]
    issue = await asyncio.create_subprocess_exec(
        *cli,
        "issue",
        "--project-id",
        project,
        "--name",
        "fixture",
        cwd=tmp_path,
        env=environment,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    stdout, stderr = await asyncio.wait_for(issue.communicate(), timeout=10)
    assert issue.returncode == 0, stderr.decode()
    issued = json.loads(stdout)
    issue_scene = await asyncio.create_subprocess_exec(
        *cli,
        "issue",
        "--project-id",
        project,
        "--name",
        "scene-editor",
        "--scene-write",
        cwd=tmp_path,
        env=environment,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    stdout, stderr = await asyncio.wait_for(issue_scene.communicate(), timeout=10)
    assert issue_scene.returncode == 0, stderr.decode()
    scene_key = json.loads(stdout)

    with TemporaryDirectory(prefix="cp-mcp-") as directory:
        path = Path(directory) / "mcp.sock"
        with (tmp_path / "mcp.log").open("wb") as log:
            server = await asyncio.create_subprocess_exec(
                *cli,
                "serve",
                "--socket",
                str(path),
                cwd=tmp_path,
                env=environment,
                stdout=log,
                stderr=log,
            )
            try:
                async with asyncio.timeout(10):
                    async with httpx.AsyncClient(
                        transport=httpx.AsyncHTTPTransport(uds=str(path))
                    ) as probe:
                        while True:
                            assert server.returncode is None, (tmp_path / "mcp.log").read_text()
                            try:
                                response = await probe.get("http://localhost/mcp")
                            except httpx.ConnectError:
                                await asyncio.sleep(0.02)
                            else:
                                assert response.status_code == 401
                                break
                assert stat.S_IMODE(path.stat().st_mode) == 0o660
                async with mcp_client(httpx.AsyncHTTPTransport(uds=str(path)), issued["token"]) as (
                    client,
                    http,
                ):
                    assert [item.name for item in (await client.list_tools()).tools] == [
                        "get_project_state"
                    ]
                    headers = {"Host": "untrusted.example"}
                    assert (await http.get("/mcp", headers=headers)).status_code == 421
                    headers = {"Origin": "https://untrusted.example"}
                    assert (await http.get("/mcp", headers=headers)).status_code == 403
                    revoke = await asyncio.create_subprocess_exec(
                        *cli,
                        "revoke",
                        issued["id"],
                        cwd=tmp_path,
                        env=environment,
                        stderr=asyncio.subprocess.PIPE,
                    )
                    _, stderr = await asyncio.wait_for(revoke.communicate(), timeout=10)
                    assert revoke.returncode == 0, stderr.decode()
                    assert (await http.get("/mcp")).status_code == 401

                scene_url = f"/api/v1/projects/{project}/scene-objects"
                before = await rest.get(scene_url)
                async with mcp_client(
                    httpx.AsyncHTTPTransport(uds=str(path)), scene_key["token"]
                ) as (client, http):
                    assert {item.name for item in (await client.list_tools()).tools} == {
                        "get_project_state",
                        "find_scene_objects",
                        "update_scene_object",
                    }
                    found = await client.call_tool(
                        "find_scene_objects",
                        {"project_id": project, "name": "Target %", "limit": 1},
                    )
                    assert not found.isError, found
                    result = found.structuredContent
                    assert result["objects"][0]["id"] == primitive
                    assert before.headers["etag"] == f'"{result["revision"]}"'
                    updated = await client.call_tool(
                        "update_scene_object",
                        {
                            "project_id": project,
                            "id": result["objects"][0]["id"],
                            "expected_revision": result["revision"],
                            "changes": {"position": [4, 5, 6], "visible": False},
                        },
                    )
                    assert not updated.isError, updated
                    assert updated.structuredContent["revision"] == result["revision"] + 1
                    after = await rest.get(scene_url)
                    assert after.headers["etag"] == f'"{result["revision"] + 1}"'
                    changed = next(obj for obj in after.json() if obj["id"] == primitive)
                    assert changed["position"] == [4, 5, 6]
                    assert changed["visible"] is False
                    assert [obj for obj in after.json() if obj["id"] != primitive] == [
                        obj for obj in before.json() if obj["id"] != primitive
                    ]
                    revoke = await asyncio.create_subprocess_exec(
                        *cli,
                        "revoke",
                        scene_key["id"],
                        cwd=tmp_path,
                        env=environment,
                        stderr=asyncio.subprocess.PIPE,
                    )
                    _, stderr = await asyncio.wait_for(revoke.communicate(), timeout=10)
                    assert revoke.returncode == 0, stderr.decode()
                    assert (await http.get("/mcp")).status_code == 401
            finally:
                if server.returncode is None:
                    server.terminate()
                    try:
                        await asyncio.wait_for(server.wait(), timeout=10)
                    except TimeoutError:
                        server.kill()
                        await server.wait()
                        raise
        assert not path.exists()


async def test_scene_grants_compact_lookup_and_revision_checked_update(project_with_mcp):
    rest, database_url, keys, project, other, primitive = project_with_mcp
    private = create_mcp_app(database_url)
    transport = httpx.ASGITransport(app=private)
    searcher = await keys.issue(project, "searcher", scene_read=True)
    writer = await keys.issue(project, "scene writer", scene_write=True)
    legacy = await keys.issue(project, "legacy writer", can_write=True)
    url = f"/api/v1/projects/{project}/scene-objects"
    other_url = f"/api/v1/projects/{other}/scene-objects"
    before, other_before = await rest.get(url), await rest.get(other_url)
    foreign_id = other_before.json()[0]["id"]
    request = {"project_id": project, "name": "target %", "limit": 1}
    async with private.router.lifespan_context(private):
        async with mcp_client(transport, writer.token) as (client, http):
            assert {t.name for t in (await client.list_tools()).tools} == {
                "get_project_state",
                "find_scene_objects",
                "update_scene_object",
            }
            first = await client.call_tool("find_scene_objects", request)
            assert not first.isError, first
            result = first.structuredContent
            assert result["objects"] == [
                {"id": primitive, "name": "Target %", "parent_id": None, "type": "primitive"}
            ]
            assert before.headers["etag"] == f'"{result["revision"]}"'
            cursor = result["next_cursor"]
            assert cursor is not None
            second = await client.call_tool("find_scene_objects", {**request, "cursor": cursor})
            assert not second.isError, second
            assert len(second.structuredContent["objects"]) == 1
            assert second.structuredContent["objects"][0]["id"] != primitive
            assert second.structuredContent["next_cursor"] is None

            literal = await client.call_tool("find_scene_objects", {**request, "name": "_"})
            assert literal.structuredContent["objects"] == []
            for invalid in ({**request, "limit": 51}, {**request, "limit": True}):
                rejected = await client.call_tool("find_scene_objects", invalid)
                assert rejected.isError
            result = first.structuredContent
            edit = {
                "project_id": project,
                "id": result["objects"][0]["id"],
                "expected_revision": result["revision"],
                "changes": {"position": [4, 5, 6], "visible": False},
            }
            for invalid, code in (
                ({**edit, "project_id": other}, "forbidden"),
                ({**edit, "id": foreign_id}, "not_found"),
                ({**edit, "changes": {"parent_id": foreign_id}}, "not_found"),
                ({**edit, "changes": {"library_asset_id": "not-scoped"}}, "invalid_arguments"),
                ({**edit, "changes": {}}, "invalid_arguments"),
                ({**edit, "expected_revision": True}, "invalid_arguments"),
                ({**edit, "changes": {"scale": [0, 1, 1]}}, "invalid_arguments"),
            ):
                denied = await client.call_tool("update_scene_object", invalid)
                assert denied.isError and denied.structuredContent["code"] == code, denied
            for name in (
                "delete_scene_object",
                "submit_job",
                "list_library_assets",
                "update_profile",
                "issue_api_key",
                "worker_claim",
            ):
                denied = await client.call_tool(name, edit)
                assert denied.isError and denied.structuredContent["code"] == "tool_unavailable"
            denied = await client.call_tool("find_scene_objects", {**request, "project_id": other})
            assert denied.isError and denied.structuredContent["code"] == "forbidden"
            denied = await client.call_tool(
                "set_default_speed",
                {"project_id": project, "expected_revision": result["revision"], "speed": 2},
            )
            assert denied.isError and denied.structuredContent["code"] == "forbidden"
            unchanged = await rest.get(url)
            assert unchanged.json() == before.json()
            assert unchanged.headers["etag"] == before.headers["etag"]

            changed = await client.call_tool("update_scene_object", edit)
            assert not changed.isError, changed
            assert changed.structuredContent == {
                "project_id": project,
                "id": primitive,
                "revision": result["revision"] + 1,
                "changes": {"position": [4, 5, 6], "visible": False},
            }
            after = await rest.get(url)
            assert after.headers["etag"] == f'"{changed.structuredContent["revision"]}"'
            assert after.json()[0]["position"] == [4, 5, 6]
            assert after.json()[0]["visible"] is False
            assert after.json()[1] == before.json()[1]
            for name, arguments in (
                ("update_scene_object", edit),
                ("find_scene_objects", {**request, "cursor": cursor}),
            ):
                stale = await client.call_tool(name, arguments)
                assert stale.isError and stale.structuredContent["code"] == "revision_conflict"

            await keys.revoke(writer.id)
            assert (await http.get("/mcp")).status_code == 401

        for key, expected in (
            (searcher, {"get_project_state", "find_scene_objects"}),
            (legacy, {"get_project_state", "set_default_speed"}),
        ):
            async with mcp_client(transport, key.token) as (client, _):
                assert {t.name for t in (await client.list_tools()).tools} == expected
                denied = await client.call_tool(
                    "update_scene_object",
                    {
                        **edit,
                        "expected_revision": changed.structuredContent["revision"],
                    },
                )
                assert denied.isError and denied.structuredContent["code"] == "tool_unavailable"
                found = await client.call_tool("find_scene_objects", request)
                assert found.isError == ("find_scene_objects" not in expected)

    final = await rest.get(url)
    assert final.json() == after.json()
    assert final.headers["etag"] == after.headers["etag"]
    other_after = await rest.get(other_url)
    assert other_after.json() == other_before.json()
    assert other_after.headers["etag"] == other_before.headers["etag"]


async def test_mcp_cli_issues_explicit_scene_grants(tmp_path, project_with_mcp):
    _, database_url, keys, project, _, _ = project_with_mcp
    process = await asyncio.create_subprocess_exec(
        sys.executable,
        "-m",
        "camera_path.mcp_cli",
        "issue",
        "--project-id",
        project,
        "--name",
        "fixture-scene",
        "--scene-write",
        cwd=tmp_path,
        env={
            "PATH": os.environ["PATH"],
            "CAMERA_PATH_DATABASE_URL": database_url,
            "CAMERA_PATH_AUTH_SECOND_FACTOR": "off",
        },
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=10)
    assert process.returncode == 0, stderr.decode()
    issued = json.loads(stdout)
    assert issued["scene_read"] and issued["scene_write"] and not issued["can_write"]
    access = await keys.authenticate(issued["token"])
    assert access is not None and access.scene_read and access.scene_write and not access.can_write
    await keys.revoke(issued["id"])
    assert await keys.authenticate(issued["token"]) is None
