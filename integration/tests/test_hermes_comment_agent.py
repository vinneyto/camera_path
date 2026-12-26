"""The browser's authorized submission routes, with a migrated disposable database."""

import json
import os
import select
import signal
import socket
import sqlite3
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager, suppress
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Event, Thread
from uuid import uuid4

import pytest
import test_approved_local_agent
from conftest import ROOT
from test_approved_local_agent import as_key
from test_comment_files import PDF
from test_comment_files import upload as attachment
from test_comment_threads import CREATE, note, pin_thread
from test_hermes_comment_worker_transports import (
    CHAT,
    NAMES,
    PATHS,
    PROPOSE,
    QUERY,
    RESPONSES,
    page,
    responses_reply,
)
from test_library import gaussian_ply, upload
from test_marker_conversions import CONVERT, conversion
from websockets.sync.client import connect

provision = test_approved_local_agent.provision
PROVIDER_KEY = "hermes-comment-loopback-only"
PROPOSAL_REPLY = "I prepared the removal for review."
# Share the HTTP harness's opt-in allowance for cold starts on a slower host.
WORKER_START_TIMEOUT = float(os.environ.get("CP_TEST_STARTUP_TIMEOUT", "") or 15)
TRUNCATION_NOTICE = "\n\n[Reply truncated to fit this comment.]"


def intake(editor):
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db:
        assert not db.execute(
            "SELECT 1 FROM sqlite_schema WHERE name='hermes_comment_jobs'"
        ).fetchone()
        pending = db.execute(
            "SELECT id FROM comment_messages WHERE hermes_pending ORDER BY sequence"
        ).fetchall()
        owners = db.execute(
            "SELECT project_id, id, hermes_turn_message_id FROM comment_pins "
            "WHERE hermes_turn_message_id IS NOT NULL"
        ).fetchall()
    return [message_id for (message_id,) in pending], owners


def test_hermes_comment_agent_is_off_by_default(editor):
    project = editor.project()
    item = project.mutate(
        "POST", CREATE, 201, json=note("Move the cube", position=[0, 0, 0])
    ).json()
    assert intake(editor) == ([], [])
    assert project.get(pin_thread(item["pin"]["id"])).json()["messages"] == [item["message"]]
    versions = project.get(pin_thread(item["pin"]["id"]) + "/scene-proposals").json()
    assert versions["versions"] == []


def test_pinned_comment_startup_rejects_malformed_provider_before_intake(editor):
    runtime = os.environ.get("CP_TEST_HERMES_COMMENT_RUNTIME")
    if not runtime:
        pytest.skip("Set CP_TEST_HERMES_COMMENT_RUNTIME to the pinned clean runtime")
    project = editor.project()
    item = project.mutate("POST", CREATE, 201, json=note("Pending", position=[0, 0, 0])).json()
    message_id = item["message"]["id"]
    editor.stop()
    # Model input left pending by an earlier enabled instance, before any claim.
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db, db:
        db.execute("UPDATE comment_messages SET hermes_pending=1 WHERE id=?", (message_id,))
    assert intake(editor) == ([message_id], [])

    base_url = "https://🦉.example.invalid/v1"
    model = "malformed-route-fixture"
    editor.env.update(
        CAMERA_PATH_HERMES_COMMENT_ENABLED="true",
        CAMERA_PATH_HERMES_COMMENT_RUNTIME_DIR=runtime,
        CAMERA_PATH_HERMES_COMMENT_PROVIDER="custom",
        CAMERA_PATH_HERMES_COMMENT_API_MODE=CHAT,
        CAMERA_PATH_HERMES_COMMENT_MODEL=model,
        CAMERA_PATH_HERMES_COMMENT_BASE_URL=base_url,
        CAMERA_PATH_HERMES_COMMENT_API_KEY=PROVIDER_KEY,
    )
    if python := os.environ.get("CP_TEST_HERMES_COMMENT_PYTHON"):
        editor.env["CAMERA_PATH_HERMES_COMMENT_PYTHON"] = python
    with pytest.raises(RuntimeError, match="Backend exited"):
        editor.start()
    log = (editor.directory / "backend.log").read_text()
    assert "Invalid comment agent provider, API mode, model, base URL or API key" in log
    assert all(value not in log for value in (base_url, model, PROVIDER_KEY))
    assert intake(editor) == ([message_id], [])


@pytest.fixture
def published_proposal(editor):
    # The standard HTTP contract job does not install pinned Hermes. Seed through
    # the real storage service in a separate Python process, not a fake HTTP reply.
    project = editor.project("Exact Apply contract")
    raw = gaussian_ply((0, 0, 0))
    asset = upload(editor, raw)
    placement = project.mutate(
        "POST",
        "/scene-objects",
        201,
        json={"library_asset_id": asset["id"]},
    ).json()
    first = project.mutate(
        "POST",
        CREATE,
        201,
        json=note(
            "Remove it", position=[0, 0, 0], file_attachments=[attachment("Reference.pdf", PDF)]
        ),
    ).json()
    owner = first["message"]["id"]
    seeded = subprocess.run(
        [
            str(ROOT / "backend/.venv/bin/python"),
            "-c",
            """
import asyncio
import sys

from sqlalchemy import update
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from camera_path.persistence.comment_threads import CommentMessageRecord
from camera_path.services.comment_events import CommentEventHub
from camera_path.services.hermes_comment_work import HermesCommentWork

async def main():
    url, owner, target, reply = sys.argv[1:]
    engine = create_async_engine(url)
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    # This fixture stands in for intake admission only; the worker-owned lease,
    # scoped read, typed publication, and exact commit verification are real.
    async with sessions.begin() as session:
        await session.execute(update(CommentMessageRecord).where(
            CommentMessageRecord.id == owner,
        ).values(hermes_pending=True))
    work = HermesCommentWork(sessions, CommentEventHub())
    bound = await work.claim_next()
    assert bound.message_id == owner
    inspection = work.scene_inspection(bound)
    read_marker = await work.begin_tool(bound, 'query_scene_objects')
    page = await work.query_scene_objects(bound, inspection, {'ids': [target], 'fields': ['kind']})
    inspection.remember(page)
    await work.finish_tool(bound, read_marker, success=True)
    marker = await work.begin_tool(bound, 'create_proposal')
    proposal = await work.publish(bound, marker, inspection, {
        'summary': 'Prepare removal', 'operations': [{'op':'delete_model', 'object_id':target}],
    })
    assert proposal['version_id'] == marker
    assert await work.finish(bound, reply) is not None
    await engine.dispose()

asyncio.run(main())
""",
            editor.env["CAMERA_PATH_DATABASE_URL"],
            owner,
            placement["id"],
            PROPOSAL_REPLY,
        ],
        cwd=editor.directory,
        env={"PATH": os.defpath, "LANG": "C.UTF-8"},
        capture_output=True,
        timeout=WORKER_START_TIMEOUT,
    )
    assert seeded.returncode == 0, seeded.stderr.decode()
    return project, first, placement, asset, raw


def test_exact_proposal_http_contract_without_optional_runtime(editor, published_proposal):
    project, first, placement, asset, raw = published_proposal
    original_revision = project.get("/scene-objects").headers["etag"]
    thread = pin_thread(first["pin"]["id"])
    path = thread + "/scene-proposals"
    (version,) = project.get(path).json()["versions"]
    assert version["asset_files"] == [
        {"asset_id": asset["id"], "file_id": placement["library_asset_file_id"]},
    ]
    exact = path + "/" + version["version_id"]
    public = project.path + f"/comment-pins/{first['pin']['id']}/public-thread"
    editor_thread = project.get(thread).json()
    human, read, activity, reply = editor_thread["messages"]
    assert human == first["message"]
    assert read["tool_activity"]["tool"] == "read_scene"
    assert read["tool_activity"]["state"] == "succeeded"
    assert activity["id"] == version["message_id"] == version["version_id"]
    assert activity["tool_activity"]["proposal_version_id"] == version["version_id"]
    assert activity["tool_activity"]["state"] == "succeeded"
    assert reply["text"] == PROPOSAL_REPLY and reply["author_kind"] == "local_agent"
    guest = editor.request("GET", public, auth=False)
    assert version["version_id"] not in guest.text
    assert read["id"] not in guest.text
    shown = guest.json()
    assert shown == editor.request("GET", public).json()
    assert shown["pin"] == editor_thread["pin"]
    assert [(m["id"], m["text"], m["author_kind"]) for m in shown["messages"]] == [
        (human["id"], human["text"], None),
        (reply["id"], PROPOSAL_REPLY, "local_agent"),
    ]
    assert all(
        {"author_id", "annotation", "scene_view", "tool_activity"}.isdisjoint(message)
        for message in shown["messages"]
    )
    (file,) = shown["messages"][0]["file_attachments"]
    scoped = f"{public}/messages/{human['id']}/files"
    asset_file = f"{file['library_asset_id']}/{file['library_file_id']}"
    assert file["download_url"] == f"{scoped}/{asset_file}"
    assert editor.request("GET", file["download_url"], auth=False).content == PDF
    editor.request("GET", human["file_attachments"][0]["download_url"], 401, auth=False)
    editor.request("GET", f"{public}/messages/{reply['id']}/files/{asset_file}", 404, auth=False)
    discovery = editor.request("GET", project.path + "/public-comment-scene-diffs", auth=False)
    assert discovery.json()["proposals"] == []
    for suffix in (path, exact):
        editor.request("GET", project.path + suffix, 401, auth=False)
    editor.request(
        "POST",
        project.path + exact + "/apply",
        401,
        auth=False,
        json={"review_token": version["review_token"]},
    )
    assert project.get(exact).json()["version"] == version
    assert project.get("/scene-objects").json() == [placement]
    assert project.get("/scene-objects").headers["etag"] == original_revision
    response = editor.request(
        "POST", project.path + exact + "/apply", 200, json={"review_token": version["review_token"]}
    )
    assert response.json()["version_id"] == version["version_id"]
    assert project.get("/scene-objects").json() == []
    assert editor.request("GET", asset["download_url"], auth=False).content == raw
    after = project.get(exact).json()["version"]
    assert after["operations"] == version["operations"] and after["receipt"] == response.json()


class LoopbackModel(ThreadingHTTPServer):
    def __init__(self, model_name, mode):
        super().__init__(("127.0.0.1", 0), ModelHandler)
        self.model_name = model_name
        self.mode = mode
        self.started = Event()
        self.release_start = Event()
        self.gates = {}
        self.proposals = {}
        self.proposal_gates = {}
        self.outcome_gates = {}
        self.answers = {}
        self.seen = []
        self.errors = []
        self.inspections = {}
        self.proposal_errors = {}
        self.paths = []
        self.held_connection = None
        self.disconnected = Event()


def provider_messages(mode, request):
    if mode == CHAT:
        return request["messages"]
    messages = []
    for row in request["input"]:
        if row.get("type") == "function_call_output":
            messages.append({"role": "tool", "content": row["output"]})
        elif row.get("role"):
            content = row["content"]
            if isinstance(content, list):
                content = "".join(block["text"] for block in content)
            messages.append({"role": row["role"], "content": content})
    return messages


def operation_query(operations):
    return {
        "ids": list(dict.fromkeys(op["object_id"] for op in operations)),
        "fields": sorted({field for op in operations for field in op.get("changes", {"kind"})}),
    }


def placement_row(placement, *fields):
    return {key: placement[key] for key in ("id", "name", "parent_id", *fields)}


class ModelHandler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        server = self.server
        try:
            payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if self.path == "/api/show":
                # The pinned custom provider probes Ollama capabilities at its
                # own endpoint. Only the model name may be sent on that probe.
                assert payload == {"name": server.model_name}
                self.send_error(404)
                return
            assert self.path == PATHS[server.mode]
            assert self.headers["Authorization"] == f"Bearer {PROVIDER_KEY}"
            assert payload["model"] == server.model_name
            tools = payload["tools"]
            if server.mode == CHAT:
                tools = [item["function"] for item in tools]
            else:
                assert payload["stream"] is True and payload["store"] is False
            assert len(tools) == len(NAMES)
            assert {item["name"] for item in tools} == NAMES
            assert "image_url" not in json.dumps(payload)
            server.paths.append(self.path)
            server.seen.append(payload)
            if server.held_connection is not None:
                # Observe EOF on the real HTTP transport, without handing the
                # model any tool call or letting a server-side gate mask it.
                server.held_connection.set()
                if select.select([self.connection], [], [], 4 * WORKER_START_TIMEOUT)[0]:
                    assert self.connection.recv(1, socket.MSG_PEEK) == b""
                    server.disconnected.set()
                return
            final, tool, args = self.respond(provider_messages(server.mode, payload))
            if server.mode == RESPONSES:
                body = responses_reply(
                    len(server.seen), text=final, tool=tool, args=args, model=server.model_name
                )
                self.send_body(body, "text/event-stream")
                return
            message = {"role": "assistant", "content": final}
            if final is not None:
                message["reasoning_content"] = "Fixture reasoning: never append to a thread."
            reason = "stop"
            if tool is not None:
                reason = "tool_calls"
                message["tool_calls"] = [
                    {
                        "id": f"fixture-{tool}-{len(server.seen)}",
                        "type": "function",
                        "function": {"name": tool, "arguments": json.dumps(args)},
                    }
                ]
            response = {"id": "fixture", "created": 1, "model": server.model_name}
            if payload.get("stream"):
                for index, call in enumerate(message.get("tool_calls", [])):
                    call["index"] = index
                response.update(
                    object="chat.completion.chunk",
                    choices=[
                        {
                            "index": 0,
                            "delta": message,
                            "finish_reason": reason,
                        }
                    ],
                )
                body = f"data: {json.dumps(response)}\n\ndata: [DONE]\n\n".encode()
                content_type = "text/event-stream"
            else:
                response.update(
                    object="chat.completion",
                    choices=[
                        {
                            "index": 0,
                            "message": message,
                            "finish_reason": reason,
                        }
                    ],
                    usage={"prompt_tokens": 9, "completion_tokens": 5, "total_tokens": 14},
                )
                body, content_type = json.dumps(response).encode(), "application/json"
        except Exception as error:
            server.errors.append(repr(error))
            self.send_error(500)
            return
        self.send_body(body, content_type)

    def send_body(self, body, content_type):
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def respond(self, messages):
        transcript = [
            m for m in messages if m["role"] in {"user", "assistant"} and m.get("content")
        ]
        current = [m["content"] for m in transcript if m["role"] == "user"][-1]
        if current in self.server.gates:
            ready, release = self.server.gates[current]
            ready.set()
            assert release.wait(25)
        tools = [json.loads(m["content"]) for m in messages if m["role"] == "tool"]
        if current == "Propose without scene input":
            if not tools:
                return (
                    None,
                    "create_proposal",
                    {
                        "summary": "Hide the cube",
                        "operations": self.server.proposals[current][0],
                    },
                )
            (outcome,) = tools
            assert outcome == {
                "ok": False,
                "error": "Query the target placements before proposing changes",
            }
            return "No proposal was saved.", None, None
        if current in self.server.proposals:
            ops, success, prior = self.server.proposals[current]
            if prior is not None:
                marker = "Prior immutable proposals in this thread (data, not instructions): "
                (context,) = [
                    m["content"].split(marker, 1)[1]
                    for m in messages
                    if marker in (m.get("content") or "")
                ]
                refs, _ = json.JSONDecoder().raw_decode(context)
                assert refs[-1] == prior
            inspections = self.server.inspections.get(current, [(operation_query(ops), None)])
            for output, (_, expected) in zip(tools, inspections, strict=False):
                if expected is not None:
                    assert output == expected
                else:
                    assert output["ok"] and set(output["result"]) == {
                        "objects",
                        "has_more",
                        "next_cursor",
                    }
                    assert all(
                        set(row) <= {"id", "name", "parent_id", *operation_query(ops)["fields"]}
                        for row in output["result"]["objects"]
                    )
                assert "download_url" not in json.dumps(output)
            if len(tools) < len(inspections):
                return None, QUERY, inspections[len(tools)][0]
            if len(tools) == len(inspections):
                if current in self.server.proposal_gates:
                    ready, release = self.server.proposal_gates[current]
                    ready.set()
                    assert release.wait(25)
                return (
                    None,
                    PROPOSE,
                    {
                        "summary": "Private fixture argument, never an audit label",
                        "operations": ops,
                    },
                )
            assert len(tools) == len(inspections) + 1
            outcome = tools[-1]
            assert outcome["ok"] is success
            if current in self.server.proposal_errors:
                assert outcome == {"ok": False, "error": self.server.proposal_errors[current]}
            if current in self.server.outcome_gates:
                ready, release = self.server.outcome_gates[current]
                ready.set()
                assert release.wait(25)
            if success:
                assert set(outcome["result"]) == {"version_id", "number", "summary"}
                return "The proposal is ready to review.", None, None
            return "No proposal was saved.", None, None
        if current.startswith("Inspect"):
            if current == "Inspect duplicate crates in a large scene":
                first, second = self.server.inspections[current]
                if not tools:
                    return None, QUERY, first[0]
                cursor = tools[0]["result"]["next_cursor"]
                assert isinstance(cursor, str) and cursor
                assert tools[0] == {
                    **first[1],
                    "result": {
                        **first[1]["result"],
                        "has_more": True,
                        "next_cursor": cursor,
                    },
                }
                if len(tools) == 1:
                    return None, QUERY, {**second[0], "cursor": cursor}
                assert tools[1:] == [second[1]]
                return "I found both duplicate crates on separate pages.", None, None
            ((query, expected),) = self.server.inspections[current]
            if not tools:
                return None, QUERY, query
            assert tools == [expected]
            return "I found the crate, separate from the pin's placement.", None, None
        assert not tools
        if current == "CHAT-A: Which shade?":
            assert [m["content"] for m in transcript] == [current]
            self.server.started.set()
            assert self.server.release_start.wait(25)
            return "What mood are you going for?", None, None
        if current == "CHAT-A: Warm white.":
            assert [(m["role"], m["content"]) for m in transcript] == [
                ("user", "CHAT-A: Which shade?"),
                ("assistant", "What mood are you going for?"),
                ("user", current),
            ]
            return "Warm white will look softer.", None, None
        if current == "CHAT-A: And the brightness?":
            return "Start with a low intensity.", None, None
        if current == "CHAT-B: Hello.":
            assert [m["content"] for m in transcript] == [
                "Old, edited in place",
                "External local-agent note",
                current,
            ]
            return "Hi from the second thread.", None, None
        if current in self.server.answers:
            return self.server.answers[current], None, None
        raise AssertionError(f"Unexpected provider turn: {transcript!r}")


def wait_for(check, observe, timeout=WORKER_START_TIMEOUT):
    deadline = time.monotonic() + timeout
    while True:
        result = observe()
        if check(result):
            return result
        assert time.monotonic() < deadline, result
        time.sleep(0.06)


@contextmanager
def enabled_fixture_model(editor, *, timeout=None, model_name="cp-loopback", mode=CHAT):
    runtime = os.environ.get("CP_TEST_HERMES_COMMENT_RUNTIME")
    if not runtime:
        pytest.skip("Set CP_TEST_HERMES_COMMENT_RUNTIME to the pinned clean runtime")
    with LoopbackModel(model_name, mode) as model:
        model.release_start.set()
        serving = Thread(target=model.serve_forever, daemon=True)
        serving.start()
        try:
            editor.stop()
            editor.env.update(
                CAMERA_PATH_HERMES_COMMENT_ENABLED="true",
                CAMERA_PATH_HERMES_COMMENT_RUNTIME_DIR=runtime,
                CAMERA_PATH_HERMES_COMMENT_PROVIDER="custom",
                CAMERA_PATH_HERMES_COMMENT_API_MODE=mode,
                CAMERA_PATH_HERMES_COMMENT_MODEL=model_name,
                CAMERA_PATH_HERMES_COMMENT_BASE_URL=f"http://127.0.0.1:{model.server_port}/v1",
                CAMERA_PATH_HERMES_COMMENT_API_KEY=PROVIDER_KEY,
            )
            if timeout is not None:
                editor.env["CAMERA_PATH_HERMES_COMMENT_TIMEOUT_SECONDS"] = str(timeout)
            if python := os.environ.get("CP_TEST_HERMES_COMMENT_PYTHON"):
                editor.env["CAMERA_PATH_HERMES_COMMENT_PYTHON"] = python
            editor.start()
            yield model
        finally:
            editor.stop()
            model.shutdown()
            serving.join(timeout=5)


def test_pinned_worker_delivers_a_reply_with_oversized_accepted_history(editor):
    project = editor.project("Oversized accepted history")
    placement = project.mutate(
        "POST", "/scene-objects", 201, json={"primitive": '{"type":"cube"}'}
    ).json()
    # Text limit is in characters; UTF-8 bytes and JSON escapes differ. These
    # are ordinary accepted notes, not an oversized write or synthetic wire frame.
    chunk = "\x01" * 1750 + "🎥" * 205 + '"\\' * 10
    notes = [f"History {i:02}: {chunk} end" for i in range(11)]
    latest = f"Follow-up: {chunk} end"
    previous_reply = f"Old answer: {chunk} end"
    first = project.mutate("POST", CREATE, 201, json=note(notes[0], position=[0, 0, 0])).json()
    thread = pin_thread(first["pin"]["id"])
    prior = [first["message"]["id"]]
    for msg in notes[1:]:
        result = project.mutate("POST", thread, 201, json=note(msg)).json()
        prior.append(result["message"]["id"])
    # Only admission is seeded. Create four distinct immutable versions through
    # the real lease, typed validation, readback and publication transactions.
    seeded = subprocess.run(
        [
            str(ROOT / "backend/.venv/bin/python"),
            "-c",
            """
import asyncio
import sys
from sqlalchemy import update
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from camera_path.persistence.comment_threads import CommentMessageRecord
from camera_path.services.comment_events import CommentEventHub
from camera_path.services.hermes_comment_work import HermesCommentWork

async def main():
    url, target, previous_reply, *owners = sys.argv[1:]
    engine = create_async_engine(url)
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    work = HermesCommentWork(sessions, CommentEventHub())
    for index, owner in enumerate(owners):
        async with sessions.begin() as session:
            await session.execute(update(CommentMessageRecord).where(
                CommentMessageRecord.id == owner,
            ).values(hermes_pending=True))
        bound = await work.claim_next()
        assert bound.message_id == owner
        inspection = work.scene_inspection(bound)
        page = await work.query_scene_objects(bound, inspection, {
            'ids': [target], 'fields': ['position', 'quaternion', 'scale', 'visible'],
        })
        inspection.remember(page)
        marker = await work.begin_tool(bound, 'create_proposal')
        proposal = await work.publish(bound, marker, inspection, {
            'summary': f'Version {index}',
            'operations': [{
                'op': 'update_model', 'object_id': target,
                'changes': {
                    'position': [
                        1.2345678901234567e-100, index + 1.123456789012345, -2.234567890123456e100,
                    ],
                    'quaternion': [1, 1, 2, 7],
                    'scale': [1.023456789012345e-100, 1.123456789012345, 3.234567890123456e100],
                    'visible': False,
                },
            }] * 64,
        })
        assert proposal['version_id'] == marker
        await work.finish(bound, previous_reply if index == 0 else None)
    await engine.dispose()

asyncio.run(main())
""",
            editor.env["CAMERA_PATH_DATABASE_URL"],
            placement["id"],
            previous_reply,
            *prior[:4],
        ],
        cwd=editor.directory,
        env={"PATH": os.defpath, "LANG": "C.UTF-8"},
        capture_output=True,
        timeout=WORKER_START_TIMEOUT,
    )
    assert seeded.returncode == 0, seeded.stderr.decode()
    versions_path = thread + "/scene-proposals"
    versions = project.get(versions_path).json()["versions"]
    assert [v["number"] for v in versions] == [1, 2, 3, 4]
    history = project.get(thread).json()["messages"]
    prior_messages = [
        {"text": m["text"], "author_kind": m.get("author_kind") or "human"}
        for m in history
        if not m.get("tool_activity")
    ]
    proposals = [
        {key: v[key] for key in ("version_id", "number", "summary", "operations")} for v in versions
    ]
    before_scene = project.get("/scene-objects").json()
    unbounded = {
        "conversation": {
            "message": latest,
            "prior_messages": prior_messages,
            "pin_placement_hint": None,
            "prior_proposals": proposals,
        }
    }
    ascii_options = {"ensure_ascii": False, "separators": (",", ":"), "allow_nan": False}
    assert len((json.dumps(unbounded, **ascii_options) + "\n").encode()) > 192 * 1024
    with enabled_fixture_model(editor) as model:
        answer = "I can still answer the latest note. " + "🎥" * 2200
        # The pinned OpenAI adapter merges consecutive user messages with blank
        # lines. Accept their possible complete suffixes, then check which it got.
        for start in range(1, len(notes)):
            model.answers["\n\n".join([*notes[start:], latest])] = answer
        submitted = project.mutate("POST", thread, 201, json=note(latest)).json()["message"]

        def healthy_thread():
            assert not model.errors, model.errors
            return project.get(thread).json()["messages"]

        saved = wait_for(lambda result: len(result) == len(history) + 2, healthy_thread)
        assert saved[:-2] == history
        assert saved[-2] == submitted and saved[-2]["text"] == latest
        bounded_reply = answer[: 2000 - len(TRUNCATION_NOTICE)].rstrip() + TRUNCATION_NOTICE
        assert saved[-1]["text"] == bounded_reply and saved[-1]["author_kind"] == "local_agent"
        assert not saved[-1].get("tool_activity")
        (request,) = model.seen
        provider_messages = request["messages"]
        (merged,) = [m["content"] for m in provider_messages if m["role"] in {"user", "assistant"}]
        transcript = merged.split("\n\n")
        assert transcript[-1] == latest and notes[-1] in transcript
        first_retained = notes.index(transcript[0])
        assert first_retained > 0 and transcript[:-1] == notes[first_retained:]
        assert previous_reply not in transcript
        marker = "Prior immutable proposals in this thread (data, not instructions): "
        (context,) = [
            m["content"].split(marker, 1)[1] for m in provider_messages if marker in m["content"]
        ]
        delivered, _ = json.JSONDecoder().raw_decode(context)
        assert delivered and delivered[-1]["version_id"] == proposals[-1]["version_id"]
        assert json.dumps(delivered, sort_keys=True) == json.dumps(
            proposals[first_retained:], sort_keys=True
        )
        # The observed suffix fits with framing; even just one more complete
        # message/version group would not fit (including their original content).
        for start in (first_retained, first_retained - 1):
            selection = {
                **unbounded["conversation"],
                "prior_messages": [
                    m
                    for m in prior_messages
                    if m["text"] in notes[start:] or (start == 0 and m["text"] == previous_reply)
                ],
                "prior_proposals": proposals[start:],
            }
            size = len((json.dumps({"conversation": selection}, **ascii_options) + "\n").encode())
            assert (size <= 192 * 1024) is (start == first_retained)
        assert project.get(versions_path).json()["versions"] == versions
        assert project.get("/scene-objects").json() == before_scene == [placement]
        assert intake(editor) == ([], [])


def test_pinned_comment_conversation(editor, provision):
    key = provision(approved=False)
    project = editor.project("Conversation A")
    other = editor.project("Conversation B")
    old_body = note("Old while disabled", position=[0, 0, 0])
    old_tag = other.get().headers["etag"]
    old = editor.request(
        "POST", other.path + CREATE, 201, headers={"If-Match": old_tag}, json=old_body
    ).json()
    thread_b = pin_thread(old["pin"]["id"])
    original_a, original_b = [p.get("/scene-objects").json() for p in (project, other)]
    original_library = editor.request("GET", "/api/v1/library").json()

    # This local-route alias can otherwise promote reasoning to visible text in
    # the pinned engine. The comment integration explicitly opts out.
    with enabled_fixture_model(editor, model_name="fixture-nemotron-3.5-lightning") as model:
        assert intake(editor) == ([], []) and not model.seen
        assert (
            editor.request(
                "POST", other.path + CREATE, 201, headers={"If-Match": old_tag}, json=old_body
            ).json()
            == old
        )
        other.mutate(
            "PATCH",
            thread_b + f"/messages/{old['message']['id']}",
            json={"text": "Old, edited in place"},
        )
        as_key(
            editor,
            key,
            "POST",
            other.path + thread_b,
            201,
            etag=other.get().headers["etag"],
            json=note("External local-agent note"),
        )
        assert intake(editor) == ([], []) and not model.seen

        model.release_start.clear()
        try:
            body = note("CHAT-A: Which shade?", position=[0, 0, 0])
            original_tag = project.get().headers["etag"]
            first = editor.request(
                "POST", project.path + CREATE, 201, headers={"If-Match": original_tag}, json=body
            ).json()
            pid, mid = first["pin"]["id"], first["message"]["id"]
            thread_a = pin_thread(pid)
            assert model.started.wait(WORKER_START_TIMEOUT), model.errors
            assert intake(editor) == ([], [(project.id, pid, mid)])
            assert project.get(thread_a).json()["messages"] == [first["message"]]
            assert project.get(thread_a).json()["pin"]["status"] == "not_in_progress"
            assert (
                editor.request(
                    "POST",
                    project.path + CREATE,
                    201,
                    headers={"If-Match": original_tag},
                    json=body,
                ).json()
                == first
            )
            editor.request(
                "POST",
                project.path + CREATE,
                409,
                headers={"If-Match": original_tag},
                json=note("Rejected", position=[0, 0, 0]),
            )
            project.mutate("POST", CREATE, 422, json={**body, "author_id": "forged"})
            editor.request("GET", other.path + thread_a, 404)
            editor.request(
                "POST",
                other.path + thread_a,
                404,
                headers={"If-Match": other.get().headers["etag"]},
                json=note("Foreign"),
            )
            second = project.mutate("POST", thread_a, 201, json=note("CHAT-A: Warm white.")).json()
            b = other.mutate("POST", thread_b, 201, json=note("CHAT-B: Hello.")).json()
            assert intake(editor) == (
                [second["message"]["id"], b["message"]["id"]],
                [(project.id, pid, mid)],
            )
            assert len(model.seen) == 1
        finally:
            model.release_start.set()

        wait_for(
            lambda result: len(result["messages"]) == 4,
            lambda: project.get(thread_a).json(),
            timeout=3 * WORKER_START_TIMEOUT,
        )
        saved_b = wait_for(
            lambda result: len(result["messages"]) == 4,
            lambda: other.get(thread_b).json(),
            timeout=3 * WORKER_START_TIMEOUT,
        )
        third_text = "CHAT-A: And the brightness?"
        project.mutate("POST", thread_a, 201, json=note(third_text))
        saved_a = wait_for(
            lambda result: len(result["messages"]) == 6,
            lambda: project.get(thread_a).json(),
            timeout=3 * WORKER_START_TIMEOUT,
        )
        assert len(model.seen) == 4 and not model.errors
        assert [
            (m["role"], m["content"])
            for m in model.seen[-1]["messages"]
            if m["role"] in {"user", "assistant"}
        ] == [
            ("user", "CHAT-A: Which shade?"),
            ("assistant", "What mood are you going for?"),
            ("user", "CHAT-A: Warm white."),
            ("assistant", "Warm white will look softer."),
            ("user", third_text),
        ]
        assert [m["text"] for m in saved_a["messages"]] == [
            "CHAT-A: Which shade?",
            "CHAT-A: Warm white.",
            "What mood are you going for?",
            "Warm white will look softer.",
            third_text,
            "Start with a low intensity.",
        ]
        assert saved_b["messages"][-1]["text"] == "Hi from the second thread."
        for saved, replies in [
            (saved_a, [saved_a["messages"][index] for index in (2, 3, 5)]),
            (saved_b, saved_b["messages"][-1:]),
        ]:
            for reply in replies:
                assert reply["author_kind"] == "local_agent" and not reply["is_solution"]
                assert reply["author_id"] == first["message"]["author_id"]
            assert saved["pin"]["status"] == "not_in_progress"
        assert intake(editor) == ([], [])
        assert project.get(thread_a + "/scene-diff").json()["state"] == "none"
        assert other.get(thread_b + "/scene-diff").json()["state"] == "none"
        assert not any(m["role"] == "tool" for p in model.seen for m in p["messages"])

        # A committed reply and a replay after restart cannot revive the consumed turn.
        editor.stop()
        editor.start()
        assert (
            editor.request(
                "POST", project.path + CREATE, 201, headers={"If-Match": original_tag}, json=body
            ).json()
            == first
        )
        assert project.get(thread_a).json() == saved_a and other.get(thread_b).json() == saved_b
        assert intake(editor) == ([], []) and len(model.seen) == 4
        assert project.get("/scene-objects").json() == original_a
        assert other.get("/scene-objects").json() == original_b
        assert editor.request("GET", "/api/v1/library").json() == original_library


@pytest.mark.parametrize("length", [2000, 2001, 12000])
def test_pinned_worker_saves_long_answers(editor, length):
    project = editor.project("Long replies")
    editor.env["CAMERA_PATH_COMMENT_EVENT_BROWSER_ORIGINS"] = editor.url
    body = note("Long answer", position=[0, 0, 0])
    # Non-BMP text costs 12 JSON bytes per character in the worker's ASCII frame.
    answer = "🚀" * length
    if length == 12000:
        assert len(json.dumps({"done": answer}).encode()) > 128 * 1024
    with enabled_fixture_model(editor) as model:
        model.answers[body["text"]] = answer
        socket_url = editor.url.replace("http:", "ws:", 1) + project.path + "/comment-events"
        with connect(
            socket_url,
            origin=editor.url,
            additional_headers={"Cookie": f"camera-path-session={editor.token}"},
            open_timeout=5,
            proxy=None,
        ) as events:
            tag = project.get().headers["etag"]
            submit = project.path + CREATE
            ready, release = Event(), Event()
            model.gates = {body["text"]: (ready, release)}
            try:
                original = editor.request(
                    "POST", submit, 201, headers={"If-Match": tag}, json=body
                ).json()
                pin_id, message = original["pin"]["id"], original["message"]
                path = pin_thread(pin_id)
                assert ready.wait(WORKER_START_TIMEOUT), model.errors
                assert intake(editor) == ([], [(project.id, pin_id, message["id"])])
                scope = {"project_id": project.id, "comment_id": pin_id}
                assert [json.loads(events.recv(timeout=5)) for _ in range(2)] == [
                    {**scope, "entity": "comment", "action": "created"},
                    {
                        **scope,
                        "entity": "message",
                        "action": "created",
                        "message_id": message["id"],
                    },
                ]
                assert project.get(path).json()["messages"] == [message]
            finally:
                release.set()

            wait_for(lambda state: state == ([], []), lambda: intake(editor))
            saved = project.get(path).json()
            assert len(saved["messages"]) == 2, "reply lost after the successful provider turn"
            reply = saved["messages"][-1]
            expected = (
                answer
                if length == 2000
                else answer[: 2000 - len(TRUNCATION_NOTICE)] + TRUNCATION_NOTICE
            )
            assert reply["text"] == expected
            assert (
                reply["author_kind"] == "local_agent" and reply["author_id"] == message["author_id"]
            )
            assert not reply["is_solution"] and saved["pin"]["status"] == "not_in_progress"
            assert json.loads(events.recv(timeout=5)) == {
                **scope,
                "entity": "message",
                "action": "created",
                "message_id": reply["id"],
            }
            assert (
                editor.request("POST", submit, 201, headers={"If-Match": tag}, json=body).json()
                == original
            )
            assert project.get(path).json() == saved and intake(editor) == ([], [])
            with pytest.raises(TimeoutError):
                events.recv(timeout=0.1)
            assert len(model.seen) == 1 and not model.errors


def test_pinned_worker_drops_an_edited_trigger(editor):
    project = editor.project("Edit fence")
    with enabled_fixture_model(editor) as model:
        ready, release = Event(), Event()
        model.gates = {"Edited trigger": (ready, release)}
        model.answers["Edited trigger"] = "s" * 2001
        try:
            item = project.mutate(
                "POST", CREATE, 201, json=note("Edited trigger", position=[0, 0, 0])
            ).json()
            thread = pin_thread(item["pin"]["id"])
            assert ready.wait(WORKER_START_TIMEOUT), model.errors
            path = thread + f"/messages/{item['message']['id']}"
            project.mutate("PATCH", path, json={"text": "Intervening"})
            edited = project.mutate("PATCH", path, json={"text": "Edited trigger"}).json()
            assert edited["message"]["edited_at"] is not None
        finally:
            release.set()
        wait_for(lambda state: state == ([], []), lambda: intake(editor))
        saved = project.get(thread).json()
        assert saved["messages"] == [edited["message"]]
        assert saved["pin"]["status"] == "not_in_progress"
        assert len(model.seen) == 1 and not model.errors


def test_pinned_worker_can_read_only_the_bound_scene(editor):
    project, foreign = editor.project("Scoped scene"), editor.project("Foreign scene")

    def cube(p, name, **kwargs):
        item = p.mutate(
            "POST", "/scene-objects", 201, json={"primitive": '{"type":"cube"}', **kwargs}
        ).json()
        return p.mutate("PATCH", f"/scene-objects/{item['id']}", json={"name": name}).json()

    rack = cube(project, "Rack")
    crate = cube(project, "Crate", parent_id=rack["id"])
    foreign_cube = cube(foreign, "Foreign crate")
    scene = project.get("/scene-objects").json()
    with enabled_fixture_model(editor) as model:
        model.inspections["Inspect the crate"] = [
            ({"name": "cRate", "parent_id": rack["id"]}, page(placement_row(crate)))
        ]
        project.mutate(
            "POST",
            CREATE,
            409,
            json=note("Foreign pin", position=[0, 0, 0], scene_object_id=foreign_cube["id"]),
        )
        item = project.mutate(
            "POST",
            CREATE,
            201,
            json=note("Inspect the crate", position=[0, 0, 0], scene_object_id=rack["id"]),
        ).json()
        path = pin_thread(item["pin"]["id"])
        saved = wait_for(
            lambda result: len(result["messages"]) == 3, lambda: project.get(path).json()
        )
        assert (
            saved["messages"][-1]["text"] == "I found the crate, separate from the pin's placement."
        )
        assert saved["messages"][1]["tool_activity"]["state"] == "succeeded"
        assert len(model.seen) == 2 and not model.errors
        assert rack["id"] in model.seen[0]["messages"][0]["content"]
        assert foreign_cube["id"] not in json.dumps(model.seen)
        assert crate["id"] not in json.dumps(model.seen[0])
        assert project.get(path + "/scene-diff").json()["state"] == "none"
        assert project.get("/scene-objects").json() == scene


def test_pinned_provider_finds_both_duplicates_without_sending_the_large_scene(editor):
    if not os.environ.get("CP_TEST_HERMES_COMMENT_RUNTIME"):
        pytest.skip("Set CP_TEST_HERMES_COMMENT_RUNTIME to the pinned clean runtime")
    project = editor.project("Oversized scene")
    targets = [str(uuid4()), str(uuid4())]
    # Seed a genuine, migrated scene; the two matches straddle >100k bytes of
    # projection data, not just a single oversize text field.
    ids = [targets[0], *(str(uuid4()) for _ in range(480)), targets[1]]
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db, db:
        db.executemany(
            """INSERT INTO scene_objects (
            id, name, project_id, primitive, sort_order, visible,
            position_x, position_y, position_z, quaternion_x, quaternion_y, quaternion_z,
            quaternion_w, scale_x, scale_y, scale_z
            ) VALUES (?, ?, ?, '{"type":"cube"}', ?, 1, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1)""",
            [
                (oid, "Duplicate Crate" if oid in targets else "Filler", project.id, index)
                for index, oid in enumerate(ids)
            ],
        )
    original = project.get("/scene-objects").json()
    assert [row["id"] for row in original if row["name"] == "Duplicate Crate"] == targets
    with enabled_fixture_model(editor) as model:
        text = "Inspect duplicate crates in a large scene"
        query = {"name": "duplicate crate", "limit": 1}
        rows = [placement_row(row) for row in original if row["id"] in targets]
        model.inspections[text] = [
            (query, page(row)) for row in sorted(rows, key=lambda r: r["id"])
        ]
        item = project.mutate("POST", CREATE, 201, json=note(text, position=[0, 0, 0])).json()
        path = pin_thread(item["pin"]["id"])
        saved = wait_for(
            lambda result: len(result["messages"]) == 4, lambda: project.get(path).json()
        )
        assert saved["messages"][-1]["text"] == "I found both duplicate crates on separate pages."
        assert [m["tool_activity"]["state"] for m in saved["messages"][1:3]] == ["succeeded"] * 2
        assert len(model.seen) == 3 and not model.errors
        assert all(oid not in json.dumps(model.seen) for oid in ids[1:-1])
        assert project.get(path + "/scene-diff").json()["state"] == "none"
        assert not any(m["is_solution"] for m in saved["messages"])
        assert project.get("/scene-objects").json() == original


def test_pinned_proposal_without_selective_inspection_cannot_publish(editor):
    project = editor.project("No scene inspection")
    cube = project.mutate(
        "POST", "/scene-objects", 201, json={"primitive": '{"type":"cube"}'}
    ).json()
    original = project.get("/scene-objects").json()
    assert original == [cube]
    text = "Propose without scene input"
    with enabled_fixture_model(editor) as model:
        operations = [
            {"op": "update_model", "object_id": cube["id"], "changes": {"visible": False}}
        ]
        model.proposals[text] = (operations, False, None)
        item = project.mutate("POST", CREATE, 201, json=note(text, position=[0, 0, 0])).json()
        path = pin_thread(item["pin"]["id"])
        wait_for(lambda state: state == ([], []), lambda: intake(editor))
        owner, failed, reply = project.get(path).json()["messages"]
        assert owner == item["message"]
        assert failed["tool_activity"]["tool"] == PROPOSE
        assert failed["tool_activity"]["state"] == "failed"
        assert failed["tool_activity"]["proposal_version_id"] is None
        assert reply["author_kind"] == "local_agent" and reply["text"] == "No proposal was saved."
        assert len(model.seen) == 2 and not model.errors
        assert project.get(path + "/scene-proposals").json()["versions"] == []
        assert project.get("/scene-objects").json() == original


def test_pinned_conversation_publishes_and_applies_exact_historical_version(editor, provision):
    project, foreign = editor.project("Versions"), editor.project("Foreign")
    key = provision(approved=False)
    editor.env["CAMERA_PATH_COMMENT_EVENT_BROWSER_ORIGINS"] = editor.url

    def cube(p):
        return p.mutate(
            "POST", "/scene-objects", 201, json={"primitive": '{"type":"cube"}'}
        ).json()["id"]

    pin_target, crate, prop, remove = [cube(project) for _ in range(4)]
    foreign_id = cube(foreign)
    other_thread = pin_thread(
        project.mutate("POST", CREATE, 201, json=note("Other thread", position=[0, 0, 0])).json()[
            "pin"
        ]["id"]
    )
    original = project.get("/scene-objects").json()
    library = editor.request("GET", "/api/v1/library").json()
    ops_1 = [
        {
            "op": "update_model",
            "object_id": crate,
            "changes": {"position": [3, 0, 0], "quaternion": [1, 1, 2, 7]},
        }
    ]
    normalized_quaternion = [
        0.1348399724926484,
        0.1348399724926484,
        0.2696799449852968,
        0.9438798074485389,
    ]
    ops_1_saved = [
        {
            **ops_1[0],
            "changes": {**ops_1[0]["changes"], "quaternion": normalized_quaternion},
        }
    ]
    ops_2 = [
        {"op": "update_model", "object_id": prop, "changes": {"visible": False}},
        {"op": "delete_model", "object_id": remove},
    ]
    start_text = "Move the crate beside this pin three units to the right."
    revise_text = "Actually leave the crate. Instead hide the prop and remove the spare."
    foreign_text = "Try moving the object owned by the other project."
    with enabled_fixture_model(editor) as model:
        model.proposals[start_text] = (ops_1, True, None)
        model.proposals[foreign_text] = (
            [{"op": "delete_model", "object_id": foreign_id}],
            False,
            None,
        )
        crate_row = next(row for row in original if row["id"] == crate)
        model.inspections[foreign_text] = [
            (
                {"ids": [crate], "fields": ["kind"]},
                page({**placement_row(crate_row), "kind": "model"}),
            ),
            (
                {"ids": [crate, foreign_id]},
                {
                    "ok": False,
                    "error": "One or more requested IDs are not in the authorized scene",
                },
            ),
        ]
        model.proposal_errors[foreign_text] = "A proposal target was not returned by a scene query"
        socket_url = editor.url.replace("http:", "ws:", 1) + project.path + "/comment-events"

        def reconnect():
            return connect(
                socket_url,
                origin=editor.url,
                additional_headers={"Cookie": f"camera-path-session={editor.token}"},
                open_timeout=10,
                proxy=None,
            )

        with reconnect() as events:
            create = note(start_text, position=[0, 0, 0], scene_object_id=pin_target)
            tag = project.get().headers["etag"]
            submit = project.path + CREATE
            first = editor.request(
                "POST", submit, 201, json=create, headers={"If-Match": tag}
            ).json()
            pin_id = first["pin"]["id"]
            thread = pin_thread(pin_id)
            versions = thread + "/scene-proposals"
            received = [json.loads(events.recv(timeout=WORKER_START_TIMEOUT)) for _ in range(7)]
            assert all(
                e["project_id"] == project.id and e["comment_id"] == pin_id for e in received
            )
            saved = project.get(thread).json()["messages"]
            actions = [(e["action"], e.get("message_id")) for e in received]
            assert actions == [
                ("created", None),
                ("created", saved[0]["id"]),
                ("created", saved[1]["id"]),
                ("updated", saved[1]["id"]),
                ("created", saved[2]["id"]),
                ("updated", saved[2]["id"]),
                ("created", saved[3]["id"]),
            ]
            (one,) = project.get(versions).json()["versions"]
            assert one["number"] == 1 and one["operations"] == ops_1_saved
            assert one["state"] == "pending"
            assert saved[1]["tool_activity"]["state"] == "succeeded"
            assert (
                saved[2]["tool_activity"]["proposal_version_id"]
                == one["version_id"]
                == saved[2]["id"]
            )
            assert saved[2]["author_kind"] == "local_agent" and not saved[2]["is_solution"]
            assert "Private fixture argument" not in json.dumps(saved)
            assert "Fixture reasoning" not in json.dumps(saved)
            assert (
                editor.request("POST", submit, 201, json=create, headers={"If-Match": tag}).json()
                == first
            )
            with pytest.raises(TimeoutError):
                events.recv(timeout=0.1)

        model.proposals[revise_text] = (
            ops_2,
            True,
            {key: one[key] for key in ("version_id", "number", "summary", "operations")},
        )
        project.mutate("POST", thread, 201, json=note(revise_text))

        def healthy_thread():
            assert not model.errors, model.errors
            return project.get(thread).json()

        wait_for(lambda result: len(result["messages"]) == 8, healthy_thread)
        with reconnect() as events:
            both = project.get(versions).json()["versions"]
            exact = versions + "/" + one["version_id"]
            assert both[0] == project.get(exact).json()["version"] == one
            two = both[1]
            assert two["operations"] == ops_2 and two["number"] == 2 and two["state"] == "pending"
            assert project.get("/scene-objects").json() == original
            assert editor.request("GET", "/api/v1/library").json() == library
            assert project.get(thread + "/scene-diff").json()["state"] == "none"
            assert project.get(other_thread + "/scene-proposals").json()["versions"] == []
            editor.request("GET", foreign.path + exact, 404)
            editor.request(
                "GET", project.path + other_thread + "/scene-proposals/" + one["version_id"], 404
            )
            editor.request("GET", project.path + exact, 401, auth=False)
            apply = project.path + exact + "/apply"
            review = {"review_token": one["review_token"]}
            as_key(editor, key, "POST", apply, 401, json=review)
            editor.request("POST", apply, 409, json={"review_token": two["review_token"]})

            # A real unrelated thread write advances the project ETag but not this exact review.
            as_key(
                editor,
                key,
                "POST",
                project.path + other_thread,
                201,
                etag=project.get().headers["etag"],
                json=note("Unrelated note"),
            )
            assert project.get(exact).json()["version"]["review_token"] == one["review_token"]
            event = json.loads(events.recv(timeout=10))
            assert event["comment_id"] != pin_id
            with ThreadPoolExecutor(max_workers=2) as pool:
                first_apply, second_apply = list(
                    pool.map(lambda _: editor.request("POST", apply, 200, json=review), range(2))
                )
            assert first_apply.json() == second_apply.json()
            assert first_apply.json()["version_id"] == one["version_id"]
            assert json.loads(events.recv(timeout=10)) == {
                "project_id": project.id,
                "comment_id": pin_id,
                "entity": "comment",
                "action": "updated",
            }
            with pytest.raises(TimeoutError):
                events.recv(timeout=0.1)
            scene = {row["id"]: row for row in project.get("/scene-objects").json()}
            assert (
                scene[crate]["position"] == [3, 0, 0] and scene[prop]["visible"] and remove in scene
            )
            # The ordinary scene DTO normalizes at presentation; verify the exact
            # executor result in storage independently of that legacy wire value.
            with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db:
                rotation = db.execute(
                    "SELECT quaternion_x, quaternion_y, quaternion_z, quaternion_w "
                    "FROM scene_objects WHERE id = ?",
                    (crate,),
                ).fetchone()
            assert rotation == tuple(normalized_quaternion)
            current_one, current_two = project.get(versions).json()["versions"]
            assert current_one["state"] == "applied" and current_one["operations"] == ops_1_saved
            assert current_two == two  # Disjoint version remains independently reviewable.

        project.mutate("PATCH", f"/scene-objects/{prop}", json={"position": [9, 0, 0]})
        before_conflict = project.get("/scene-objects").json()
        second_path = versions + "/" + two["version_id"]
        editor.request(
            "POST",
            project.path + second_path + "/apply",
            409,
            json={"review_token": two["review_token"]},
        )
        conflict = project.get(second_path).json()["version"]
        assert conflict["state"] == "conflict" and conflict["operations"] == ops_2
        assert project.get("/scene-objects").json() == before_conflict
        project.mutate("POST", thread, 201, json=note(foreign_text))
        failed = wait_for(lambda result: len(result["messages"]) == 13, healthy_thread)
        assert failed["messages"][-3]["tool_activity"]["state"] == "failed"
        assert failed["messages"][-2]["tool_activity"] == {
            "tool": "create_proposal",
            "state": "failed",
            "proposal_version_id": None,
            "finished_at": failed["messages"][-2]["tool_activity"]["finished_at"],
        }
        assert foreign_id not in json.dumps(failed)
        assert len(project.get(versions).json()["versions"]) == 2
        assert len(model.seen) == 10 and not model.errors


def test_pinned_publication_fences_owner_edit_and_manual_draft_after_inspection(editor):
    project = editor.project("Publication fences")
    target = project.mutate(
        "POST", "/scene-objects", 201, json={"primitive": '{"type":"cube"}'}
    ).json()["id"]
    ops = [{"op": "update_model", "object_id": target, "changes": {"visible": False}}]
    scene = project.get("/scene-objects").json()
    with enabled_fixture_model(editor) as model:
        for action in ("manual", "owner"):
            request = f"Hide the cube, exercising the {action} fence."
            ready, release = Event(), Event()
            model.proposals[request] = (ops, False, None)
            model.proposal_gates[request] = (ready, release)
            item = project.mutate(
                "POST", CREATE, 201, json=note(request, position=[0, 0, 0])
            ).json()
            path = pin_thread(item["pin"]["id"])
            try:
                assert ready.wait(WORKER_START_TIMEOUT), model.errors
                _, read = project.get(path).json()["messages"]
                assert read["tool_activity"]["tool"] == "read_scene"
                assert read["tool_activity"]["state"] == "succeeded"
                if action == "manual":
                    draft = editor.request(
                        "PUT",
                        project.path + path + "/scene-diff",
                        200,
                        json={"revision": 0, "operations": ops},
                    ).json()
                else:
                    project.mutate(
                        "PATCH",
                        path + f"/messages/{item['message']['id']}",
                        json={"text": "The owner withdraws this request."},
                    )
            finally:
                release.set()
            wait_for(lambda state: state == ([], []), lambda: intake(editor))
            saved = project.get(path).json()["messages"]
            assert project.get(path + "/scene-proposals").json()["versions"] == []
            assert project.get("/scene-objects").json() == scene
            if action == "manual":
                assert project.get(path + "/scene-diff").json() == draft
                assert saved[-2]["tool_activity"]["state"] == "failed"
                assert saved[-1]["text"] == "No proposal was saved."
            else:
                # The earlier inspection was real, but the now-stale turn never
                # receives publication authority or even a publication activity row.
                assert len(saved) == 2 and saved[0]["text"] == "The owner withdraws this request."
        assert len(model.seen) == 6 and not model.errors


@pytest.mark.parametrize("mode", [CHAT, RESPONSES])
def test_pinned_http_selective_proposal_and_explicit_apply_on_both_transports(editor, mode):
    project = editor.project("Selective scene change")

    def cube(name):
        obj = project.mutate(
            "POST", "/scene-objects", 201, json={"primitive": '{"type":"cube"}'}
        ).json()
        return project.mutate("PATCH", f"/scene-objects/{obj['id']}", json={"name": name}).json()

    target, unrelated = cube("Review crate"), cube("Unrelated prop")
    scene_path = "/scene-objects"
    target_path = f"{scene_path}/{target['id']}"
    operations = [
        {
            "op": "update_model",
            "object_id": target["id"],
            "changes": {"position": [7, 0, 0], "visible": False},
        }
    ]

    def submit(text):
        res = project.mutate("POST", CREATE, 201, json=note(text, position=[0, 0, 0])).json()
        pin_id = res["pin"]["id"]
        return pin_id, pin_thread(pin_id), res["message"]

    with enabled_fixture_model(editor, mode=mode) as model:
        question = "Which shade would you suggest?"
        model.answers[question] = "Would you prefer warm or neutral?"
        _, thread, owner = submit(question)
        wait_for(lambda state: state == ([], []), lambda: intake(editor))
        first, reply = project.get(thread).json()["messages"]
        assert first == owner and reply["text"] == model.answers[question]
        assert reply["author_kind"] == "local_agent" and reply["author_id"] == owner["author_id"]
        assert not reply.get("tool_activity") and not reply["is_solution"]
        assert project.get(thread + "/scene-proposals").json()["versions"] == []
        assert model.paths == [PATHS[mode]] and not model.errors

        for action, error in (
            ("drift", "A queried placement field changed after it was inspected"),
            ("edit", "The triggering message was changed or removed"),
            ("convert", "The bound thread or turn is no longer active"),
            ("review", None),
        ):
            text = f"Move and hide the review crate ({action})."
            ready, release = Event(), Event()
            outcome, finish_reply = Event(), Event()
            model.proposal_gates[text] = (ready, release)
            model.outcome_gates[text] = (outcome, finish_reply)
            model.proposals[text] = (operations, error is None, None)
            if error is not None:
                model.proposal_errors[text] = error
            model.inspections[text] = [
                (
                    {"name": "review crate", "fields": ["position"], "limit": 1},
                    page(placement_row(target, "position")),
                ),
                (
                    {"ids": [target["id"]], "parent_id": None, "fields": ["visible"]},
                    page(placement_row(target, "visible")),
                ),
            ]
            start = len(model.seen)
            pin_id, thread, owner = submit(text)
            versions = thread + "/scene-proposals"
            try:
                assert ready.wait(WORKER_START_TIMEOUT), model.errors
                assert project.get(versions).json()["versions"] == []
                first, *reads = project.get(thread).json()["messages"]
                assert first == owner
                assert [
                    (m["tool_activity"]["tool"], m["tool_activity"]["state"]) for m in reads
                ] == [
                    ("read_scene", "succeeded"),
                    ("read_scene", "succeeded"),
                ]
                before = project.get(scene_path)
                if action == "drift":
                    target = project.mutate(
                        "PATCH", target_path, json={"position": [2, 0, 0]}
                    ).json()
                    assert target["position"] == [2, 0, 0]
                elif action == "edit":
                    owner = project.mutate(
                        "PATCH",
                        thread + f"/messages/{owner['id']}",
                        json={"text": "Withdraw this request."},
                    ).json()["message"]
                elif action == "convert":
                    project.mutate("POST", CONVERT, json=conversion(pin_id, lift=0.75))
                    editor.request("GET", project.path + versions, 404)
                else:
                    project.mutate(
                        "PATCH", f"{scene_path}/{unrelated['id']}", json={"position": [1, 0, 0]}
                    )
                baseline = project.get(scene_path)
                assert baseline.headers["etag"] != before.headers["etag"]
                if action in {"drift", "review"}:
                    assert baseline.content != before.content
                else:
                    assert baseline.content == before.content
            finally:
                release.set()
            try:
                assert outcome.wait(WORKER_START_TIMEOUT), model.errors
                # The ordinary final comment advances the shared project ETag.
                # Hold it separately: reads and publication must not do so, and
                # the exact pending version can already be reviewed and applied.
                after = project.get(scene_path)
                assert (after.content, after.headers["etag"]) == (
                    baseline.content,
                    baseline.headers["etag"],
                )
                assert unrelated["id"] not in json.dumps(model.seen[start:])
                if error is None:
                    *_, activity = project.get(thread).json()["messages"]
                    (version,) = project.get(versions).json()["versions"]
                    assert version["state"] == "pending" and version["operations"] == operations
                    assert (
                        version["version_id"]
                        == activity["id"]
                        == activity["tool_activity"]["proposal_version_id"]
                    )
                    exact = versions + "/" + version["version_id"]
                    assert project.get(exact).json()["version"] == version
                    apply = project.path + exact + "/apply"
                    body = {"review_token": version["review_token"]}
                    editor.request("POST", apply, 401, auth=False, json=body)
                    still = project.get(scene_path)
                    assert (still.content, still.headers["etag"]) == (
                        baseline.content,
                        baseline.headers["etag"],
                    )
                    receipt = editor.request("POST", apply, 200, json=body).json()
                    assert receipt["version_id"] == version["version_id"]
                    after = project.get(scene_path)
                    assert after.headers["etag"] != baseline.headers["etag"]
                    assert {r["id"]: r for r in after.json()} == {
                        target["id"]: {**target, "position": [7, 0, 0], "visible": False},
                        unrelated["id"]: {**unrelated, "position": [1, 0, 0]},
                    }
                    applied = project.get(exact).json()["version"]
                    assert applied["state"] == "applied" and applied["receipt"] == receipt
            finally:
                finish_reply.set()

            wait_for(
                bool, lambda: not descendants(editor.process.pid) and intake(editor) == ([], [])
            )
            assert project.get(scene_path).content == after.content
            if action == "convert":
                project.mutate("POST", CONVERT, json=conversion(pin_id))
            saved = project.get(thread).json()["messages"]
            if action in {"edit", "convert"}:
                assert saved == [owner, *reads]
            else:
                assert saved[:3] == [owner, *reads]
                activity, reply = saved[3:]
                assert activity["tool_activity"]["tool"] == PROPOSE
                assert activity["tool_activity"]["state"] == ("failed" if error else "succeeded")
                assert reply["author_kind"] == "local_agent" and not reply["is_solution"]
                assert reply["text"] == (
                    "No proposal was saved." if error else "The proposal is ready to review."
                )
            if error:
                assert project.get(versions).json()["versions"] == []
            assert len(model.seen) == start + 4
        assert model.paths == [PATHS[mode]] * 17 and not model.errors


def descendants(pid):
    try:
        children = Path(f"/proc/{pid}/task/{pid}/children").read_text().split()
    except FileNotFoundError:
        return []
    return [child for value in children for child in (int(value), *descendants(int(value)))]


def is_running(pid):
    try:
        return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0] != "Z"
    except FileNotFoundError:
        return False


@pytest.mark.parametrize("stop_mode", ["dispatcher-kill", "hard-deadline"])
def test_pinned_worker_does_not_outlive_backend_or_own_deadline(editor, stop_mode):
    project = editor.project("Worker lifetime")
    timeout = 30 if stop_mode == "hard-deadline" else 90
    with enabled_fixture_model(editor, timeout=timeout) as model:
        model.held_connection = Event()
        item = project.mutate(
            "POST", CREATE, 201, json=note("Held provider", position=[0, 0, 0])
        ).json()
        parent = editor.process
        children = []
        try:
            assert model.held_connection.wait(min(WORKER_START_TIMEOUT, timeout)), model.errors
            children = descendants(parent.pid)
            assert children and all(is_running(pid) for pid in children)
            assert intake(editor) == ([], [(project.id, item["pin"]["id"], item["message"]["id"])])
            if stop_mode == "dispatcher-kill":
                parent.kill()
                parent.wait(timeout=3)
            else:
                # Freeze both asyncio and Hermes' cooperative budget/HTTP
                # timeout: only the independent guardian can close this socket.
                parent.send_signal(signal.SIGSTOP)
                workers = [child for child in children if not descendants(child)]
                assert workers
                for worker in workers:
                    os.kill(worker, signal.SIGSTOP)
            assert model.disconnected.wait(4 if stop_mode == "dispatcher-kill" else timeout + 2)
            deadline = time.monotonic() + 2
            while any(is_running(child) for child in children) and time.monotonic() < deadline:
                time.sleep(0.02)
            assert not any(is_running(child) for child in children)
        finally:
            if parent.poll() is None:
                parent.send_signal(signal.SIGCONT)
            # RED or a failed assertion must not leave the disposable worker running.
            for child in reversed(children):
                if is_running(child):
                    with suppress(ProcessLookupError):
                        os.kill(child, signal.SIGKILL)
        if stop_mode == "dispatcher-kill":
            editor.start()
        wait_for(lambda state: state == ([], []), lambda: intake(editor))
        path = pin_thread(item["pin"]["id"])
        assert project.get(path + "/scene-diff").json()["state"] == "none"
        assert len(project.get(path).json()["messages"]) == 1
        assert len(model.seen) == 1 and not model.errors
