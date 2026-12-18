"""Exercise the local Gateway fence under adversarial ordering using the pinned SDK."""

import asyncio
import importlib
import importlib.util
import json
import sys
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Event, Thread
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest

PLUGIN = Path(__file__).resolve().parents[1] / "hermes_comment_bridge/plugin/camera-path-bridge"
PROJECT, PIN, MESSAGE, OBJECT = (str(uuid4()) for _ in range(4))
GENERATION = uuid4().hex
APPROVAL = "v1:" + "a" * 64
ROUTE = "agent:main:local:dm:control"
OWNER = "owner@example.test"
MOVE = {"object_id": OBJECT, "position": [1, 2, 3], "etag": '"8"'}


class State(dict):
    def set(self, key, value):
        self[key] = value


@pytest.fixture
def gateway(monkeypatch, tmp_path):
    pytest.importorskip("gateway.platforms.base", reason="requires the pinned Hermes SDK")
    from gateway.config import PlatformConfig
    from gateway.platform_registry import PlatformEntry, platform_registry
    from gateway.session_context import clear_session_vars, set_session_vars

    name = "camera_path_bridge_write_fence"
    spec = importlib.util.spec_from_file_location(name, PLUGIN / "__init__.py")
    assert spec and spec.loader
    bridge_module = importlib.util.module_from_spec(spec)
    monkeypatch.setitem(sys.modules, name, bridge_module)
    spec.loader.exec_module(bridge_module)
    sdk = importlib.import_module(f"{name}.platform_adapter")
    platform_registry.register(
        PlatformEntry(sdk.PLATFORM, "Camera Path", lambda _: None, lambda: True)
    )
    scene = importlib.import_module(f"{name}.scene_api")
    api_error = scene.SceneAPIError
    state = State()
    key = tmp_path / "agent.key"
    key.write_text("cpkey_" + "a" * 43)
    key.chmod(0o600)
    config = {
        "mode": "gateway",
        "owner_user_id": OWNER,
        "api_url": "http://127.0.0.1:8000",
        "api_token_file": str(key),
    }
    bridge = bridge_module.Bridge(SimpleNamespace(state=state, get_config=config.get))
    approved_identity = [APPROVAL]
    monkeypatch.setattr(bridge, "_gateway_approval", lambda: approved_identity[0])
    bridge._save(
        {
            "id": "control",
            "route": ROUTE,
            "owner": OWNER,
            "project": PROJECT,
            "generation": GENERATION,
            "since_ms": 1,
            "language": "en",
            "mode": "gateway",
            "approval": APPROVAL,
        },
        "active",
    )
    data = {
        "session_id": "control",
        "generation": GENERATION,
        "created_ms": 2,
        "event": {
            "project_id": PROJECT,
            "pin_id": PIN,
            "message_id": MESSAGE,
            "has_annotation": False,
        },
        "message": {"id": MESSAGE, "text": "Подвинь кресло."},
    }
    arriving, release, relay_closed = Event(), Event(), Event()
    control = {"point": None, "failure": None, "reply_failure": None, "changed": True}
    writes = []
    relay_status: dict[str, int | str | None] = {
        "generation": GENERATION,
        "session_id": "control",
        "enabled_since_ms": 1,
        "control_revision": 1,
        **dict.fromkeys(bridge_module.COUNTS, 0),
    }

    def block(point):
        if control["point"] == point:
            control["point"] = None  # The disable command's own relay calls never pause.
            arriving.set()
            assert release.wait(5), f"test worker not released at {point}"

    def relay(op, project, **fields):
        assert project == PROJECT
        if op == "status":
            snapshot = relay_status.copy()
            block("final_relay_status" if control.pop("at_final_status", False) else "relay_status")
            return snapshot
        assert op == "disable" and fields["generation"] == GENERATION
        relay_status.update(generation=None, session_id=None, enabled_since_ms=None)
        relay_closed.set()
        return relay_status.copy()

    monkeypatch.setattr(bridge, "_relay", relay)

    class Backend:
        def list_objects(self, project):
            assert project == PROJECT
            return {"etag": MOVE["etag"], "objects": [{"id": OBJECT, "position": [0, 0, 0]}]}

        def thread(self, project, pin):
            assert (project, pin) == (PROJECT, PIN)
            block("event_preflight")
            control["at_final_status"] = True
            return {"pin": {"id": PIN}, "messages": [data["message"]]}

        def move_object(self, project, obj, position, etag, permitted):
            assert (project, obj, position, etag) == (
                PROJECT,
                OBJECT,
                MOVE["position"],
                MOVE["etag"],
            )
            block("scene_preflight")
            with permitted(control["changed"]) as granted:
                if not granted:
                    raise api_error("forbidden")
                if control["changed"]:
                    writes.append(("PATCH", position))
            block("patch_sent")
            if control["failure"]:
                raise api_error(control["failure"])
            return {
                "object": {"id": obj, "position": position},
                "etag": '"9"',
                "changed": control["changed"],
            }

        def reply(self, project, pin, client, text, permitted):
            assert (project, pin, client) == (PROJECT, PIN, sdk.reply_id(PROJECT, PIN, MESSAGE))
            block("reply_preflight")
            with permitted(True) as granted:
                if not granted:
                    raise api_error("forbidden")
                writes.append(("POST", text))
            block("post_sent")
            if control["reply_failure"]:
                raise api_error(control["reply_failure"])
            return {"id": MESSAGE}

    api = Backend()
    adapter = sdk.CameraPathAdapter(
        PlatformConfig(), bridge, api, (config["api_url"], str(key), OWNER), None
    )
    tools = sdk.SceneTools(bridge, api)
    bridge.gateway = adapter
    chat = sdk.route(PROJECT, PIN)

    @contextmanager
    def scope():
        adapter.accepting = True
        adapter.loop = asyncio.get_running_loop()
        tokens = set_session_vars(
            platform=sdk.PLATFORM,
            chat_id=chat,
            message_id=MESSAGE,
            actor_id=OWNER,
            session_key=f"agent:test:camera-path:dm:{chat}",
        )
        try:
            with sdk.turn_scope(sdk.Turn(adapter, data, asyncio.Event())):
                yield
        finally:
            clear_session_vars(tokens)

    def command(raw):
        return bridge.command(
            raw,
            session_id="control",
            session_key=ROUTE,
            platform="local",
            source=SimpleNamespace(user_id=OWNER, chat_id="control"),
        )

    async def send(text):
        text = sdk.transform_llm_output(platform=sdk.PLATFORM, response_text=text)
        return await adapter.send(chat, text, MESSAGE, {"notify": True})

    def replace_gate(kind):
        if kind == "adapter":
            bridge.gateway = None
        else:
            approved_identity[0] = "v1:" + "b" * 64

    def set_api(api):
        adapter.api = tools.api = api

    return SimpleNamespace(
        tools=tools,
        scope=scope,
        disable=lambda: command("disable"),
        status=lambda: command("status"),
        bridge=bridge,
        relay_status=relay_status,
        scene=scene,
        set_api=set_api,
        block=block,
        send=send,
        writes=writes,
        control=control,
        replace_gate=replace_gate,
        arriving=arriving,
        release=release,
        relay_closed=relay_closed,
    )


@pytest.fixture
def loopback(gateway, monkeypatch):
    """Use the production SceneAPI over TCP; pause at deterministic transport boundaries."""
    project = f"/api/v1/projects/{PROJECT}"
    objects = f"{project}/scene-objects"
    thread = f"{project}/comment-pins/{PIN}/thread"
    token = "cpkey_" + "a" * 43
    chair = {
        "id": OBJECT,
        "project_id": PROJECT,
        "name": "Chair",
        "position": [0, 0, 0],
        "quaternion": [0, 0, 0, 1],
        "scale": [1, 1, 1],
        "visible": True,
        "parent_id": None,
    }
    pin = {
        "id": PIN,
        "text": "Подвинь кресло.",
        "status": "not_in_progress",
        "position": [0, 0, 0],
        "scene_object_id": OBJECT,
    }
    messages = [{"id": MESSAGE, "text": pin["text"], "is_solution": False}]
    received = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            pass

        def respond(self, status, value):
            if self.command != "GET":
                gateway.block("before_headers")
                if gateway.control.get("drop_response"):
                    return  # Commit above, then close the connection without a receipt.
            raw = json.dumps(value).encode()
            self.send_response(status)
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("ETag", f'"{8 + len(received)}"')
            self.end_headers()
            if self.command != "GET":
                gateway.block("response_body")
            self.wfile.write(raw)

        def payload(self, path):
            assert self.path == path
            assert self.headers["Authorization"] == f"Bearer {token}"
            assert self.headers["If-Match"] == MOVE["etag"]
            data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            received.append(self.command)
            return data

        def do_GET(self):
            assert self.headers["Authorization"] == f"Bearer {token}"
            assert self.path in (objects, thread)
            result = [chair] if self.path == objects else {"pin": pin, "messages": messages}
            self.respond(200, result)

        def do_PATCH(self):
            data = self.payload(f"{objects}/{OBJECT}")
            assert data == {"position": MOVE["position"]}
            chair.update(data)
            self.respond(200, chair)

        def do_POST(self):
            data = self.payload(thread)
            message = {
                "id": str(uuid4()),
                "text": data["text"],
                "is_solution": False,
                "author_kind": "local_agent",
            }
            messages.append(message)
            self.respond(201, {"pin": pin, "message": message})

    real_send = httpx.Client.send

    def send(client, request, **kwargs):
        if request.method != "GET":
            gateway.block("before_send")
        return real_send(client, request, **kwargs)

    monkeypatch.setattr(httpx.Client, "send", send)
    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        worker = Thread(target=lambda: server.serve_forever(poll_interval=0.05), daemon=True)
        worker.start()
        gateway.set_api(gateway.scene.SceneAPI(f"http://127.0.0.1:{server.server_port}", token))
        try:
            yield received
        finally:
            server.shutdown()
            worker.join()


@pytest.mark.parametrize("method", ["PATCH", "POST"])
@pytest.mark.parametrize("point", ["before_send", "before_headers", "response_body"])
def test_disable_is_not_confirmed_until_http_send_exits_but_can_precede_body(
    gateway, loopback, method, point
):
    async def drive():
        with gateway.scope():
            if method == "PATCH":
                assert json.loads(await gateway.tools.list_objects({}))["etag"] == MOVE["etag"]
            gateway.control["point"] = point
            call = gateway.tools.move_object(MOVE) if method == "PATCH" else gateway.send("A note.")
            worker = asyncio.create_task(call)
            try:
                assert await asyncio.to_thread(gateway.arriving.wait, 2)
                disabled = await asyncio.wait_for(asyncio.to_thread(gateway.disable), 3)
                assert not worker.done()
                assert gateway.relay_status["generation"] is None
                # The actual HTTP server sees no mutation until the request reaches it.
                assert loopback == ([] if point == "before_send" else [method])
                if point != "response_body":
                    assert "Disable pending; local admission is off" in disabled
                    assert "bridge disabled" not in disabled
                    assert gateway.bridge.get_binding()["phase"] == "disabling"
                else:
                    assert "bridge disabled" in disabled
            finally:
                gateway.release.set()
                result = await worker
            if method == "PATCH":
                assert json.loads(result)["changed"] is True
                assert not (await gateway.send("No reply after disabling.")).success
            else:
                assert result.success
            assert loopback == [method]  # No automatic retry or rollback.
            assert "bridge disabled" in await asyncio.to_thread(gateway.status)

    asyncio.run(drive())


def test_disable_confirmation_waits_for_failed_send_without_retry_or_rollback(gateway, loopback):
    async def drive():
        with gateway.scope():
            assert json.loads(await gateway.tools.list_objects({}))["etag"] == MOVE["etag"]
            gateway.control.update(point="before_headers", drop_response=True)
            writer = asyncio.create_task(gateway.tools.move_object(MOVE))
            disable = None
            try:
                assert await asyncio.to_thread(gateway.arriving.wait, 2)
                assert loopback == ["PATCH"]
                disable = asyncio.create_task(asyncio.to_thread(gateway.disable))
                assert await asyncio.to_thread(gateway.relay_closed.wait, 2)
                # This takes the local gate lock while disable waits on the send.
                assert gateway.bridge.get_binding()["phase"] == "disabling"
                assert not disable.done()
            finally:
                gateway.release.set()
                result = await writer
                disabled = await disable if disable is not None else ""
            assert "bridge disabled" in disabled
            assert json.loads(result) == {"error": "held_observed"}
            assert loopback == ["PATCH"]

    asyncio.run(drive())


@pytest.mark.parametrize(
    "point, move, committed",
    [
        ("scene_preflight", True, False),
        ("event_preflight", True, False),
        ("relay_status", True, False),
        ("final_relay_status", True, False),
        ("patch_sent", True, True),
        ("reply_preflight", False, False),
        ("post_sent", False, True),
    ],
)
def test_disable_does_not_wait_for_preflight_or_readback(gateway, point, move, committed):
    async def drive():
        with gateway.scope():
            if move:
                assert json.loads(await gateway.tools.list_objects({}))["etag"] == MOVE["etag"]
            gateway.control["point"] = point
            call = gateway.tools.move_object(MOVE) if move else gateway.send("A note.")
            worker = asyncio.create_task(call)
            disable = None
            try:
                assert await asyncio.to_thread(gateway.arriving.wait, 2)
                disable = asyncio.create_task(asyncio.to_thread(gateway.disable))
                result = await asyncio.wait_for(asyncio.shield(disable), 2)
                assert "bridge disabled" in result
                assert not worker.done()
            finally:
                gateway.release.set()
                result = await worker
                if disable is not None:
                    await disable
            if move:
                result = json.loads(result)
                assert (result.get("changed") is True) is committed
                assert not (await gateway.send("Wrongly claiming success.")).success
            else:
                assert result.success is committed
            if not committed:
                assert gateway.writes == []
            elif move:
                assert gateway.writes == [("PATCH", MOVE["position"])]
            else:
                [(method, text)] = gateway.writes
                assert method == "POST" and "A note." in text

    asyncio.run(drive())


@pytest.mark.parametrize("fault", ["missing_list", "other_turn", "wrong_id", "wrong_etag"])
def test_move_requires_exact_receipt_from_this_turn(gateway, fault):
    async def drive():
        if fault == "other_turn":
            with gateway.scope():
                assert json.loads(await gateway.tools.list_objects({}))["etag"] == MOVE["etag"]
        with gateway.scope():
            args = MOVE.copy()
            if fault in {"wrong_id", "wrong_etag"}:
                assert json.loads(await gateway.tools.list_objects({}))["etag"] == MOVE["etag"]
            if fault == "wrong_id":
                args["object_id"] = str(uuid4())
            if fault == "wrong_etag":
                args["etag"] = '"9"'
            assert json.loads(await gateway.tools.move_object(args)) == {
                "error": "scene_list_receipt_required"
            }
            # A failed attempt cannot turn into a second automatic attempt in the same event.
            assert json.loads(await gateway.tools.move_object(MOVE)) == {
                "error": "scene_move_already_attempted"
            }
        assert not gateway.writes

    asyncio.run(drive())


def test_parallel_move_attempt_cannot_forward_twice(gateway):
    async def drive():
        with gateway.scope():
            await gateway.tools.list_objects({})
            gateway.control["point"] = "scene_preflight"
            first = asyncio.create_task(gateway.tools.move_object(MOVE))
            try:
                assert await asyncio.to_thread(gateway.arriving.wait, 2)
                result = await asyncio.wait_for(gateway.tools.move_object(MOVE), 2)
                assert json.loads(result) == {"error": "scene_move_already_attempted"}
            finally:
                gateway.release.set()
                assert json.loads(await first)["changed"] is True
        assert gateway.writes == [("PATCH", MOVE["position"])]

    asyncio.run(drive())


@pytest.mark.parametrize("kind", ["adapter", "approval"])
def test_final_claim_rechecks_gate_identity(gateway, kind):
    async def drive():
        with gateway.scope():
            assert json.loads(await gateway.tools.list_objects({}))["etag"] == MOVE["etag"]
            gateway.control["point"] = "final_relay_status"
            worker = asyncio.create_task(gateway.tools.move_object(MOVE))
            try:
                assert await asyncio.to_thread(gateway.arriving.wait, 2)
                gateway.replace_gate(kind)
            finally:
                gateway.release.set()
                result = await worker
            assert json.loads(result) == {"error": "forbidden"}
            assert not gateway.writes

    asyncio.run(drive())


@pytest.mark.parametrize(
    "failure, changed, expected",
    [
        ("forbidden", False, "Агент не изменил положение объекта."),
        ("held", True, "Не удалось подтвердить изменение положения объекта."),
        (
            "held_observed",
            True,
            "Объект в запрошенной позиции, но не подтверждено, кто его переместил.",
        ),
        (None, False, "Объект уже в запрошенной позиции; изменений нет."),
        (None, True, "Положение объекта изменено и проверено."),
    ],
)
def test_reply_uses_write_disposition_and_ambiguous_post_is_never_retried(
    gateway, failure, changed, expected
):
    async def drive():
        with gateway.scope():
            await gateway.tools.list_objects({})
            gateway.control.update(failure=failure, changed=changed, reply_failure="held")
            result = json.loads(await gateway.tools.move_object(MOVE))
            assert result.get("error") == failure
            if failure:
                assert "changed" not in result
            assert (await gateway.send("Model says it edited everything.")).error == "held"
            assert not (await gateway.send("Retry the post.")).success
            assert [text for method, text in gateway.writes if method == "POST"] == [expected]

    asyncio.run(drive())


def test_read_only_turn_keeps_natural_clarification(gateway):
    async def drive():
        with gateway.scope():
            await gateway.tools.list_objects({})
            assert (await gateway.send("  Какое именно кресло?  ")).success
            [(method, text)] = gateway.writes
            assert method == "POST" and "Какое именно кресло?" in text

    asyncio.run(drive())
