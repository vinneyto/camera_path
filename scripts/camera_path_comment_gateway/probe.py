"""Opt-in stock #348 acceptance; run with the pinned Hermes archive on PYTHONPATH."""

import asyncio
import importlib.util
import json
import os
import random
import secrets
import signal
import socket
import sqlite3
import subprocess
import sys
import threading
from contextlib import asynccontextmanager, closing
from http.server import ThreadingHTTPServer
from pathlib import Path
from uuid import uuid4

import httpx
import uvicorn
from hermes_cli.gateway_client import DEFAULT_MAX_FRAME_BYTES, GatewayClient
from hermes_cli.gateway_runtime import discover_gateway_endpoint
from plugins.dashboard_auth.basic import hash_password
from starlette.applications import Starlette
from starlette.responses import Response
from starlette.routing import Route
from tests.gateway.fixtures.shared_authority_peer import ModelPeer as StockTestModelPeer
from tests.gateway.fixtures.webapp_gated_sign_out_peer import PASSWORD, USER
from websockets.asyncio.client import connect
from websockets.exceptions import InvalidStatus


def varied_reply(prefix, size):
    # A repeated character or line would correctly trip the stock repetition guard.
    words = (
        "abstract",
        "battery",
        "captain",
        "divided",
        "engineer",
        "families",
        "garden",
        "highway",
        "island",
        "journey",
        "kitchen",
        "lantern",
        "midnight",
        "notebook",
        "orchestra",
        "painting",
        "quarter",
        "railroad",
        "sentence",
        "thousand",
        "universe",
        "village",
        "weather",
        "yesterday",
        "zipper",
        "butterfly",
        "cylinder",
        "fountain",
        "harness",
        "keyboard",
        "mountain",
        "ribbon",
    )
    varied = " ".join(random.Random(348).choices(words, k=size // 6))
    return prefix + varied[: size - len(prefix) - 1] + "!"


HOME = Path(os.environ["HERMES_HOME"])
LOG = HOME / "process.log"
REPO = Path(__file__).resolve().parents[2]
LONG_PROMPT = "WEBUI_LONG WS_SHARED "
LONG_PROMPT += "現" * (2_125 - len(LONG_PROMPT))
LONG_REPLY = "LONG_FINAL_WS_SHARED "
LONG_REPLY += "é" * (2_050 - len(LONG_REPLY))
ACK = "LOCAL_ACK_WS_SHARED"
TEXTS = ["BLOCK_FIFO CP_FIRST WS_SHARED", LONG_PROMPT, "CP_THIRD WS_SHARED"]
NEAR_LIMIT_REPLY = varied_reply("NEAR_LIMIT_WS_SHARED ", 24 * 1024 - 2)
FENCE_FIRST = "FENCE_FIRST WS_SHARED"
FENCE_SECOND = "FENCE_SECOND WS_SHARED"
FENCE_SIBLING = "FENCE_SIBLING WS_SHARED"
p = REPO / "integration/tests/conftest.py"
sys.path.insert(0, str(p.parent))
loader = importlib.util.spec_from_file_location("cp348_fixture", p)
harness = importlib.util.module_from_spec(loader)
loader.loader.exec_module(harness)


class ModelPeer(StockTestModelPeer):
    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        last = next(
            (
                m.get("content", "")
                for m in reversed(request.get("messages", []))
                if m.get("role") == "user"
            ),
            "",
        )
        marker = json.dumps(last)
        if "BLOCK_FIFO" in marker:
            self.server.blocked.set()
            assert self.server.release.wait(15), "fixture model gate timed out"
        reply = ACK
        if "WEBUI_LONG" in marker:
            reply = LONG_REPLY
        elif "CP_THIRD" in marker:
            reply = NEAR_LIMIT_REPLY
        elif "WEB_OVERSIZED" in marker:
            reply = varied_reply("OVERSIZED_FINAL ", 540_016)
        (self.server.requests if "messages" in request else self.server.metadata_requests).append(
            request
        )
        base = {"id": "chatcmpl-local", "model": "local-wire-stub", "created": 1}
        stream = request.get("stream")
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream" if stream else "application/json")
        self.end_headers()
        message = {"role": "assistant", "content": reply}
        if stream:
            for delta, finish in [(message, None), ({}, "stop")]:
                chunk = {
                    **base,
                    "object": "chat.completion.chunk",
                    "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
                }
                self.wfile.write(("data: " + json.dumps(chunk) + "\n\n").encode())
                self.wfile.flush()
            self.wfile.write(b"data: [DONE]\n\n")
        else:
            self.wfile.write(
                json.dumps(
                    {
                        **base,
                        "object": "chat.completion",
                        "choices": [{"index": 0, "message": message, "finish_reason": "stop"}],
                        "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
                    }
                ).encode()
            )


def write_config(model_port, web_port):
    url = f"http://127.0.0.1:{model_port}/v1"
    (HOME / "config.yaml").write_text(
        json.dumps(
            {
                "gateway": {"multiplex_profiles": False},
                "model": {
                    "provider": "custom",
                    "default": "local-wire-stub",
                    "base_url": url,
                    "context_length": 512000,
                },
                "auxiliary": {"title_generation": {"enabled": False}},
                "memory": {"memory_enabled": False, "user_profile_enabled": False},
                "webapp": {
                    "enabled": True,
                    "port": web_port,
                    "public_url": f"http://hermes-webapp.test:{web_port}",
                },
                "dashboard": {
                    "basic_auth": {
                        "username": USER,
                        "password_hash": hash_password(PASSWORD),
                        "secret": "private-fixture-not-a-production-credential",
                    }
                },
            }
        )
    )
    return url


@asynccontextmanager
async def daemon(model_url):
    env = dict(os.environ, OPENAI_API_KEY="loopback-only", OPENAI_BASE_URL=model_url)
    with LOG.open("a") as log:
        proc = subprocess.Popen(
            [sys.executable, "-B", "-m", "hermes_cli.main", "gateway", "run", "--sessions-only"],
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=subprocess.STDOUT,
        )
        os.chmod(LOG, 0o600)
        try:
            for _ in range(600):
                discovery = await asyncio.to_thread(discover_gateway_endpoint, HOME, timeout=0.5)
                if discovery.state == "ready":
                    break
                assert proc.poll() is None, f"Gateway exited: {proc.returncode}, see {LOG}"
                await asyncio.sleep(0.2)
            else:
                raise AssertionError(
                    f"Gateway never ready: {discovery.state} ({discovery.reason_code}), see {LOG}"
                )
            yield discovery.endpoint
        finally:
            proc.send_signal(signal.SIGINT)
            try:
                status = await asyncio.to_thread(proc.wait, 20)
                print(f"gateway_exit={status}", flush=True)
            except subprocess.TimeoutExpired:
                proc.kill()
                await asyncio.to_thread(proc.wait)


@asynccontextmanager
async def webapp(origin, first=True):
    page = {"Origin": origin, "Sec-Fetch-Site": "same-origin"}
    url = origin.replace("http:", "ws:") + "/api/ws?native_dial=browser"
    ticket_url = "/api/webapp/socket-ticket?socket=gateway"
    async with httpx.AsyncClient(base_url=origin, trust_env=False, timeout=15) as browser:
        denied = await browser.post(ticket_url, headers=page)
        assert denied.status_code == 401, (denied.status_code, denied.text)
        try:
            async with connect(url, origin=origin, proxy=None):
                raise AssertionError("unauthenticated Webapp WS unexpectedly accepted")
        except InvalidStatus as e:
            assert e.response.status_code == 403
        signed_in = await browser.post(
            "/auth/password-login",
            headers=page,
            json={"provider": "basic", "username": USER, "password": PASSWORD},
        )
        assert signed_in.status_code == 200, (signed_in.status_code, signed_in.text)
        minted = await browser.post(ticket_url, headers=page)
        assert minted.status_code == 200, (minted.status_code, minted.text)
        ticket = minted.json()["ticket"]
        async with connect(
            url,
            origin=origin,
            proxy=None,
            max_size=DEFAULT_MAX_FRAME_BYTES,
            subprotocols=["hermes-gateway-v1", f"hermes-gateway-ticket.{ticket}"],
        ) as ws:
            if first:
                assert (await browser.get("/api/sessions")).status_code == 200
                print(
                    "webapp_auth: mint=200 unauthenticated_mint=401 unauthenticated_ws=403",
                    flush=True,
                )
            async with GatewayClient(ws) as client:
                yield client


@asynccontextmanager
async def renderer(origin, sid):
    process = await asyncio.create_subprocess_exec(
        os.environ["GATE_NODE"],
        str(Path(__file__).with_name("probe_browser.cjs")),
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
    )
    try:
        process.stdin.write(
            json.dumps(
                dict(origin=origin, sid=sid, user=USER, password=PASSWORD, texts=TEXTS)
            ).encode()
        )
        await process.stdin.drain()
        process.stdin.close()
        marked = await asyncio.wait_for(process.stdout.readline(), 105)
        assert marked, f"Renderer exited without a submission ({process.returncode})"
        yield json.loads(marked)["submitted"]
        remaining = await asyncio.wait_for(process.stdout.read(), 65)
        print(remaining.decode().strip(), flush=True)
        assert await process.wait() == 0
    finally:
        if process.returncode is None:
            process.terminate()
            await process.wait()


async def until(function, description):
    try:
        async with asyncio.timeout(90):
            while True:
                if value := await asyncio.to_thread(function):
                    return value
                await asyncio.sleep(0.2)
    except TimeoutError as exc:
        raise AssertionError(description) from exc


@asynccontextmanager
async def private_peer():
    # AF_UNIX's path length is constrained; keep it short and within this task's workspace.
    root = Path(os.environ["CP_SOCKET_DIR"])
    root.mkdir(mode=0o700)
    files = [root / name for name in ("pk", "sk")]
    key = secrets.token_urlsafe(36)
    for file, value in zip(files, (key, secrets.token_urlsafe(36)), strict=True):
        with os.fdopen(os.open(file, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w") as stream:
            stream.write(value + "\n")
    sock = root / "s"
    with (HOME / "peer.log").open("w") as log:
        proc = subprocess.Popen(
            [
                sys.executable,
                "-B",
                str(REPO / "scripts/camera_path_comment_gateway/peer.py"),
                "--socket",
                str(sock),
                "--peer-key-file",
                str(files[0]),
                "--seal-key-file",
                str(files[1]),
            ],
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=subprocess.STDOUT,
        )
        try:
            await until(sock.exists, "private peer listening")
            yield sock, key
        finally:
            proc.terminate()
            await asyncio.to_thread(proc.wait, 15)


class SubmitFenceProbe:
    def __init__(self):
        self.pause_poll = False
        self.poll_entered = asyncio.Event()
        self.poll_release = asyncio.Event()
        self.submit_entered = asyncio.Event()
        self.submit_release = asyncio.Event()
        self.calls = []
        self.stock_acks = []
        self.observed_pins = []


@asynccontextmanager
async def lose_first_responses(sock, fence):
    dropped = {}
    upstream = httpx.AsyncClient(
        base_url="http://owner.invalid",
        trust_env=False,
        transport=httpx.AsyncHTTPTransport(uds=str(sock)),
        timeout=20,
    )
    sent = []

    async def proxy(request):
        path, wire = request.url.path, await request.body()
        if path == "/observe":
            fence.observed_pins.append(json.loads(wire)["pin_id"])
        if path == "/observe" and fence.pause_poll and not fence.poll_entered.is_set():
            fence.poll_entered.set()
            await asyncio.wait_for(fence.poll_release.wait(), 12)
        marker = json.loads(wire).get("text") if path == "/submit" else None
        if marker in (FENCE_FIRST, FENCE_SECOND, FENCE_SIBLING):
            fence.calls.append(marker)
        if marker == FENCE_FIRST:
            fence.submit_entered.set()
            # Keep the request alive on the Unix relay after its API caller is cancelled.
            # The real stock RPC only happens when released; the later API can't see its ACK.
            await asyncio.wait_for(fence.submit_release.wait(), 90)
        result = await upstream.post(
            path, content=wire, headers={"Authorization": request.headers.get("authorization", "")}
        )
        if marker in (FENCE_FIRST, FENCE_SECOND, FENCE_SIBLING) and result.status_code == 200:
            fence.stock_acks.append(marker)
        if marker == FENCE_FIRST:
            assert result.status_code == 200
            return Response(status_code=502)
        if result.status_code == 200 and path in ("/bind", "/submit"):
            sent.append((path, wire, result.content))
            if path not in dropped:
                # The owner committed but Camera Path gets no admission receipt.
                dropped[path] = result.content
                return Response(status_code=502)
        return Response(
            result.content, status_code=result.status_code, media_type="application/json"
        )

    path = sock.with_name("relay")
    config = uvicorn.Config(
        Starlette(routes=[Route("/{op}", proxy, methods=["POST"])]),
        uds=str(path),
        log_level="warning",
        access_log=False,
        lifespan="off",
    )
    server = uvicorn.Server(config)
    task = asyncio.create_task(server.serve())
    try:
        await until(lambda: server.started, "lost-ACK fixture relay ready")
        yield path, dropped, sent
    finally:
        fence.poll_release.set()
        fence.submit_release.set()
        server.should_exit = True
        await task
        await upstream.aclose()


def fresh(project, msg, pin=None):
    body = dict(text=msg, client_message_id=str(uuid4()))
    if pin is None:
        body["position"] = [0, 0, 0]
    base = f"/comment-pins/{pin}/thread" if pin else "/comment-pins/thread"
    return project.mutate("POST", base, 201, json=body).json()["pin"]["id"]


def db_rows(directory, query, args=()):
    with closing(sqlite3.connect(f"file:{directory / 'db.sqlite3'}?mode=ro", uri=True)) as db:
        return db.execute(query, args).fetchall()


def observed(project, pin, length):
    body = project.get(f"/comment-pins/{pin}/thread").json()
    return body if len(body["messages"]) >= length else None


async def verify_submit_fence(fence, backend, project, pin, sibling, directory):
    fence.pause_poll = True
    await asyncio.wait_for(fence.poll_entered.wait(), 10)
    try:
        await asyncio.to_thread(fresh, project, FENCE_FIRST, pin)
        with closing(sqlite3.connect(directory / "db.sqlite3")) as db, db:
            changed = db.execute(
                "UPDATE comment_event_outbox SET attempts=5 WHERE pin_id=? AND hermes_input=?",
                (pin, FENCE_FIRST),
            ).rowcount
            assert changed == 1
    finally:
        fence.poll_release.set()
    await asyncio.wait_for(fence.submit_entered.wait(), 15)
    previous_pid = backend.process.pid
    await asyncio.to_thread(fresh, project, FENCE_SECOND, pin)
    thread_path = f"/comment-pins/{pin}/thread"
    before = await asyncio.to_thread(project.get, thread_path)
    both_events = "SELECT * FROM comment_event_outbox WHERE pin_id=? ORDER BY project_revision"
    binding_query = "SELECT * FROM comment_gateway_threads WHERE pin_id=?"
    events, binding = (
        db_rows(directory, both_events, (pin,)),
        db_rows(directory, binding_query, (pin,)),
    )
    assert len(binding) == 1
    await asyncio.to_thread(
        project.mutate,
        "POST",
        "/comment-pins/convert",
        json={
            "marker_id": pin,
            "destination": "anchor",
            "lift": 1,
            "client_conversion_id": str(uuid4()),
        },
    )
    await asyncio.to_thread(backend.request, "GET", project.path + thread_path, 404)
    suspended = len(fence.observed_pins)
    await asyncio.to_thread(backend.stop)
    await asyncio.to_thread(backend.start)
    assert backend.process.pid != previous_pid
    # This proves the replacement worker ran while the first RPC could still commit.
    await asyncio.to_thread(fresh, project, FENCE_SIBLING, sibling)
    await until(lambda: observed(project, sibling, 4), "other pin progresses under the fence")
    assert fence.stock_acks == [FENCE_SIBLING]
    assert fence.calls == [FENCE_FIRST, FENCE_SIBLING]
    assert pin not in fence.observed_pins[suspended:]
    assert db_rows(directory, both_events, (pin,)) == events
    assert db_rows(directory, binding_query, (pin,)) == binding
    await asyncio.to_thread(
        project.mutate,
        "POST",
        "/comment-pins/convert",
        json={
            "marker_id": pin,
            "destination": "comment",
            "client_conversion_id": str(uuid4()),
        },
    )
    assert (await asyncio.to_thread(project.get, thread_path)).json() == before.json()
    await until(lambda: pin in fence.observed_pins[suspended:], "restored pin resumes observation")
    assert fence.calls == [FENCE_FIRST, FENCE_SIBLING]  # The same-pin successor still cannot pass.
    fence.submit_release.set()
    settled = await until(
        lambda: observed(project, pin, 20), "late fence-owner receipt and successor"
    )
    assert [r["text"] for r in settled["messages"][16:]] == [FENCE_FIRST, ACK, FENCE_SECOND, ACK]
    assert settled["messages"][:16] == before.json()["messages"][:16]
    assert fence.stock_acks == [FENCE_SIBLING, FENCE_FIRST, FENCE_SECOND]
    assert fence.calls == [FENCE_FIRST, FENCE_SIBLING, FENCE_SECOND]
    ((attempts, delivered, pending),) = db_rows(
        directory,
        "SELECT attempts, delivered_at_ms, gateway_submit_pending FROM comment_event_outbox "
        "WHERE pin_id=? AND hermes_input=?",
        (pin, FENCE_FIRST),
    )
    assert attempts == 6 and delivered is not None and not pending
    print(
        "PASS: raise/restart/restore preserved the exact bound thread and held last-attempt fence; "
        "another pin progressed, and the late stock receipt released the successor without replay",
        flush=True,
    )


async def run(model, model_url, port):
    origin = f"http://127.0.0.1:{port}"
    directory = HOME / "cp"
    directory.mkdir()
    backend = harness.Backend(directory)
    fence = SubmitFenceProbe()
    try:
        async with (
            private_peer() as (sock, key),
            lose_first_responses(sock, fence) as (proxy, lost, sent),
        ):
            async with daemon(model_url):
                await asyncio.to_thread(backend.setup)
                await asyncio.to_thread(backend.login)
                project = await asyncio.to_thread(backend.project, "Check #348")
                another = await asyncio.to_thread(backend.project, "Other project")
                disabled = await asyncio.to_thread(fresh, project, "NO_TRIGGER WS_SHARED")
                assert not db_rows(directory, "SELECT event_id FROM comment_event_outbox")
                await asyncio.to_thread(backend.stop)
                backend.env["CAMERA_PATH_COMMENT_EVENTS"] = json.dumps(
                    {
                        "editor_username": backend.email,
                        "gateway_socket": str(proxy),
                        "gateway_peer_key": key,
                    }
                )
                await asyncio.to_thread(backend.start)
                pin = await asyncio.to_thread(fresh, project, TEXTS[0])
                await until(lambda: lost.get("/bind"), "lost create ACK")
                await asyncio.to_thread(backend.stop)
                await asyncio.to_thread(backend.start)
                assert await asyncio.to_thread(model.blocked.wait, 45), "No upstream inference"
                started = await until(
                    lambda: (
                        value
                        if (value := observed(project, pin, 1))["pin"]["status"] == "in_progress"
                        else None
                    ),
                    "observed the running turn",
                )
                assert len(started["messages"]) == 1
                model.release.set()
                await until(lambda: lost.get("/submit"), "lost submit ACK")
                await asyncio.to_thread(backend.stop)
                await asyncio.to_thread(backend.start)
                first = await until(lambda: observed(project, pin, 2), "first reply")
                assert first["messages"][1]["author_kind"] == "local_agent"
                ((handle,),) = db_rows(
                    directory, "SELECT handle FROM comment_gateway_threads WHERE pin_id=?", (pin,)
                )
                sid = handle.split(".", 1)[0]
                await until(
                    lambda: db_rows(
                        directory,
                        "SELECT delivered_at_ms FROM comment_event_outbox WHERE pin_id=? "
                        "AND delivered_at_ms IS NOT NULL",
                        (pin,),
                    ),
                    "stock ACK or canonical observation reconciled the lost reply",
                )
                bind = [row for row in sent if row[0] == "/bind"]
                submits = [row for row in sent if row[0] == "/submit"]
                assert (
                    len(bind) == 2
                    and len(submits) in (1, 2)
                    and bind[0] == bind[1]
                    and all(send == submits[0] for send in submits)
                )
                print(
                    "PASS: lost create and submit success responses reconciled across CP restarts",
                    flush=True,
                )
                print(
                    "PASS: CP commit used a private peer; observed in_progress during inference",
                    flush=True,
                )
                # Wrong key and wrong binding cannot reach the owner.
                async with httpx.AsyncClient(
                    base_url="http://private.invalid",
                    trust_env=False,
                    transport=httpx.AsyncHTTPTransport(uds=str(sock)),
                ) as http:
                    request = {
                        "project_id": project.id,
                        "pin_id": pin,
                        "handle": handle,
                        "cursor": None,
                    }
                    assert (await http.post("/observe", json=request)).status_code == 401
                    assert (
                        await http.post(
                            "/observe", headers={"Authorization": "Bearer wrong-key"}, json=request
                        )
                    ).status_code == 401
                    request["pin_id"] = disabled
                    assert (
                        await http.post(
                            "/observe", headers={"Authorization": "Bearer " + key}, json=request
                        )
                    ).status_code == 403
                    assert (
                        await http.post(
                            "/prompt.submit", headers={"Authorization": "Bearer " + key}, json={}
                        )
                    ).status_code == 404
                # The browser writes while CP is offline; then CP catches up and sends again.
                await asyncio.to_thread(backend.stop)
                async with renderer(origin, sid):
                    async with webapp(origin) as web:
                        await web.rpc("session.resume", session_id=sid)
                        for _ in range(150):
                            rows = (await web.rpc("session.transcript", session_id=sid))["rows"]
                            if len(rows) == 4:
                                break
                            await asyncio.sleep(0.2)
                        else:
                            raise AssertionError("Browser turn did not settle")
                    await asyncio.to_thread(backend.start)
                    await until(lambda: observed(project, pin, 4), "cold CP reflected browser")
                    await asyncio.to_thread(fresh, project, TEXTS[2], pin)
                    mixed = await until(lambda: observed(project, pin, 6), "third reply")
                    assert [r["text"] for r in mixed["messages"][::2]] == TEXTS
                    assert [r["text"] for r in mixed["messages"][1::2]] == [
                        ACK,
                        LONG_REPLY,
                        NEAR_LIMIT_REPLY,
                    ]
                    assert [r.get("author_kind") for r in mixed["messages"]] == [
                        None,
                        "local_agent",
                    ] * 3
                    assert mixed["pin"]["status"] == "in_progress"
                    assert len({r["id"] for r in mixed["messages"]}) == 6
                    assert len(db_rows(directory, "SELECT event_id FROM comment_event_outbox")) == 2
                    print(
                        "PASS: browser 2125-char prompt and 2050-char final mirrored in full, "
                        "once, with following rows after CP reconnect",
                        flush=True,
                    )
                sibling, foreign = await asyncio.gather(
                    asyncio.to_thread(fresh, project, "SIBLING_PIN WS_SHARED"),
                    asyncio.to_thread(fresh, another, "OTHER_PROJECT WS_SHARED"),
                )
                await until(lambda: observed(project, sibling, 2), "sibling reply")
                await until(lambda: observed(another, foreign, 2), "other project reply")
                assert (
                    len(db_rows(directory, "SELECT DISTINCT handle FROM comment_gateway_threads"))
                    == 3
                )
                assert not observed(project, disabled, 2)
                assert observed(project, pin, 6) == mixed
                old_history = project.get("/chat/messages").json()
                assert old_history == []
                saved = project.mutate(
                    "POST",
                    "/chat/user-messages",
                    201,
                    json={"id": "ordinary-chat", "message": "Unrelated project chat"},
                )
                assert project.get("/chat/messages").json() == [saved.json()]
                assert observed(project, pin, 6) == mixed
                # Hold one browser turn, then admit from both surfaces against the same FIFO.
                model.blocked.clear()
                model.release.clear()
                hold_text = "BLOCK_FIFO WEB_HOLD WS_SHARED"
                concurrent_web = "WEB_CONCURRENT WS_SHARED"
                concurrent_cp = "CP_CONCURRENT WS_SHARED"
                async with webapp(origin) as web:
                    await web.rpc("session.resume", session_id=sid)
                    await web.rpc(
                        "prompt.submit",
                        session_id=sid,
                        text=hold_text,
                        submission_id="web-hold",
                        surface="desktop",
                    )
                    assert await asyncio.to_thread(model.blocked.wait, 20)
                    await asyncio.gather(
                        asyncio.to_thread(fresh, project, concurrent_cp, pin),
                        web.rpc(
                            "prompt.submit",
                            session_id=sid,
                            text=concurrent_web,
                            submission_id="web-concurrent",
                            surface="desktop",
                        ),
                    )
                    for _ in range(90):
                        pending = (await web.rpc("session.resume", session_id=sid))["pending"]
                        if len([item for item in pending if item["status"] == "queued"]) == 2:
                            break
                        await asyncio.sleep(0.1)
                    else:
                        raise AssertionError(
                            "Did not observe two queued writes to the same conversation"
                        )
                    model.release.set()
                    mixed = await until(
                        lambda: observed(project, pin, 12), "concurrent writers settled"
                    )
                    reflected = [r["text"] for r in mixed["messages"][6::2]]
                    assert reflected[0] == hold_text and set(reflected[1:]) == {
                        concurrent_web,
                        concurrent_cp,
                    }
                    assert len(model.requests) == 8
                    print(
                        "PASS: CP and WebUI admitted separate concurrent writes into one FIFO",
                        flush=True,
                    )
                    # The stock renderer uses this field for model-only widget submissions.
                    # It can leave a role=assistant row in the transcript with no visible user.
                    await asyncio.to_thread(backend.stop)
                    hidden = await web.rpc(
                        "prompt.submit",
                        session_id=sid,
                        text="INTERNAL_CONTROL WS_SHARED",
                        submission_id="web-hidden",
                        surface="desktop",
                        display_kind="hidden",
                    )
                    for _ in range(90):
                        receipt = await web.rpc(
                            "prompt.receipt", session_id=sid, admission_id=hidden["admission_id"]
                        )
                        if receipt["outcome"] == "completed":
                            break
                        await asyncio.sleep(0.2)
                    else:
                        raise AssertionError("Hidden control turn did not settle")
                fingerprint = db_rows(
                    directory,
                    "SELECT event_id, hermes_input, delivered_at_ms "
                    "FROM comment_event_outbox ORDER BY event_id",
                )
            async with daemon(model_url):
                await asyncio.to_thread(backend.start)
                assert observed(project, pin, 12) == mixed
                assert (
                    db_rows(
                        directory,
                        "SELECT event_id, hermes_input, delivered_at_ms "
                        "FROM comment_event_outbox ORDER BY event_id",
                    )
                    == fingerprint
                )
                async with webapp(origin) as web:
                    assert (await web.rpc("session.resume", session_id=sid))[
                        "stored_session_id"
                    ] == sid
                    huge = await web.rpc(
                        "prompt.submit",
                        session_id=sid,
                        text="WEB_OVERSIZED WS_SHARED",
                        submission_id="web-oversized-after-restart",
                        surface="desktop",
                    )
                    async with asyncio.timeout(90):
                        while True:
                            receipt = await web.rpc(
                                "prompt.receipt",
                                session_id=sid,
                                admission_id=huge["admission_id"],
                            )
                            if receipt["status"] == "terminal":
                                assert receipt["outcome"] == "completed", receipt["outcome"]
                                break
                            await asyncio.sleep(0.25)
                    receipt = await web.rpc(
                        "prompt.receipt",
                        session_id=sid,
                        admission_id=huge["admission_id"],
                        include_result=True,
                    )
                    final_id = receipt["result"]["persisted_turn"]["final_assistant_row_id"]
                    transcript = await web.rpc(
                        "session.transcript",
                        session_id=sid,
                        order="latest",
                        limit=2,
                        inline_images=False,
                    )
                    (final,) = [r for r in transcript["rows"] if r["row_id"] == final_id]
                    assert final["role"] == "assistant" and len(final["text"]) == 540_016
                    print("PASS: stock committed a 540,016-character visible final", flush=True)
                    after = await until(
                        lambda: observed(project, pin, 14), "projection after Gateway restart"
                    )
                    assert after["messages"][:12] == mixed["messages"]
                    assert [msg["text"] for msg in after["messages"][12:]] == [
                        "WEB_OVERSIZED WS_SHARED",
                        "[Message exceeds the Camera Path display limit. Open it in Hermes.]",
                    ]
                    assert after["pin"]["status"] == "in_progress"
                    await web.rpc(
                        "prompt.submit",
                        session_id=sid,
                        text="WEB_FOLLOWING WS_SHARED",
                        submission_id="web-following-after-restart",
                        surface="desktop",
                    )
                    following = await until(lambda: observed(project, pin, 16), "after oversize")
                    assert following["messages"][:14] == after["messages"]
                    assert [msg["text"] for msg in following["messages"][14:]] == [
                        "WEB_FOLLOWING WS_SHARED",
                        ACK,
                    ]
                    assert len({msg["id"] for msg in following["messages"]}) == 16
                    print(
                        "PASS: oversized final retained one placeholder and later rows appeared "
                        "once after Gateway restart; hidden control output excluded",
                        flush=True,
                    )
                    await verify_submit_fence(fence, backend, project, pin, sibling, directory)

        assert len(model.requests) == 14
        print(
            "PASS: CP → stock Chromium Webapp → CP; ordered once; sibling pins isolated; "
            "no echoes or automatic Done",
            flush=True,
        )
    finally:
        await asyncio.to_thread(backend.close)


def main():
    if HOME.joinpath("config.yaml").exists() or HOME.joinpath("state.db").exists():
        raise SystemExit("Use a new empty disposable HERMES_HOME, never an existing profile")
    model = ThreadingHTTPServer(("127.0.0.1", 0), ModelPeer)
    model.requests, model.metadata_requests = [], []
    model.blocked, model.release = threading.Event(), threading.Event()
    threading.Thread(target=model.serve_forever, daemon=True).start()
    with socket.socket() as chosen:
        chosen.bind(("127.0.0.1", 0))
        port = chosen.getsockname()[1]
    try:
        asyncio.run(run(model, write_config(model.server_port, port), port))
    finally:
        model.release.set()
        model.shutdown()
        model.server_close()


if __name__ == "__main__":
    main()
