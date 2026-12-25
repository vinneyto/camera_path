"""The browser's authorized submission routes, with a migrated disposable database."""

import json
import os
import select
import signal
import socket
import sqlite3
import time
from contextlib import closing, contextmanager, suppress
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Event, Thread
from uuid import uuid4

import pytest
import test_approved_local_agent
from test_approved_local_agent import as_key
from test_comment_threads import CREATE, note, pin_thread
from websockets.sync.client import connect

provision = test_approved_local_agent.provision
NAMES = {"read_scene"}
PROVIDER_KEY = "hermes-comment-loopback-only"
GRAPH_LIMIT_ERROR = "The complete scene graph exceeds the agent context limit; no graph was sent"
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


class LoopbackModel(ThreadingHTTPServer):
    def __init__(self, model_name):
        super().__init__(("127.0.0.1", 0), ModelHandler)
        self.model_name = model_name
        self.started = Event()
        self.release_start = Event()
        self.gates = {}
        self.answers = {}
        self.seen = []
        self.errors = []
        self.graph = None
        self.held_connection = None
        self.disconnected = Event()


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
            assert self.path == "/v1/chat/completions"
            assert self.headers["Authorization"] == f"Bearer {PROVIDER_KEY}"
            assert payload["model"] == server.model_name
            assert len(payload["tools"]) == len(NAMES)
            assert {item["function"]["name"] for item in payload["tools"]} == NAMES
            assert "image_url" not in json.dumps(payload)
            server.seen.append(payload)
            if server.held_connection is not None:
                # Observe EOF on the real HTTP transport, without handing the
                # model any tool call or letting a server-side gate mask it.
                server.held_connection.set()
                if select.select([self.connection], [], [], 4 * WORKER_START_TIMEOUT)[0]:
                    assert self.connection.recv(1, socket.MSG_PEEK) == b""
                    server.disconnected.set()
                return
            final, tool, args = self.respond(payload["messages"])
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
        tools = [m for m in messages if m["role"] == "tool"]
        if current.startswith("Inspect"):
            if not tools:
                return None, "read_scene", {}
            (output,) = [m["content"].strip() for m in tools]
            if current == "Inspect oversized graph":
                assert output == json.dumps(
                    {"ok": False, "error": GRAPH_LIMIT_ERROR}, separators=(",", ":")
                )
                return "The complete graph is too large to inspect.", None, None
            assert json.loads(output) == {"ok": True, "result": self.server.graph}
            assert "graph_receipt" not in output and "download_url" not in output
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
def enabled_fixture_model(editor, *, timeout=None, model_name="cp-loopback"):
    runtime = os.environ.get("CP_TEST_HERMES_COMMENT_RUNTIME")
    if not runtime:
        pytest.skip("Set CP_TEST_HERMES_COMMENT_RUNTIME to the pinned clean runtime")
    with LoopbackModel(model_name) as model:
        model.release_start.set()
        serving = Thread(target=model.serve_forever, daemon=True)
        serving.start()
        try:
            editor.stop()
            editor.env.update(
                CAMERA_PATH_HERMES_COMMENT_ENABLED="true",
                CAMERA_PATH_HERMES_COMMENT_RUNTIME_DIR=runtime,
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
    expected = [
        {
            "id": row["id"],
            "name": name,
            "parent_id": parent,
            "kind": "model",
            "visible": True,
            "sort_order": index,
            "position": [0, 0, 0],
            "quaternion": [0, 0, 0, 1],
            "scale": [1, 1, 1],
            "primitive": {"type": "cube", "color": "#60a5fa"},
            "light": None,
            "asset": None,
        }
        for index, (row, name, parent) in enumerate(
            [(rack, "Rack", None), (crate, "Crate", rack["id"])]
        )
    ]
    with enabled_fixture_model(editor) as model:
        model.graph = {"placements": expected}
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
            lambda result: len(result["messages"]) == 2, lambda: project.get(path).json()
        )
        assert (
            saved["messages"][-1]["text"] == "I found the crate, separate from the pin's placement."
        )
        assert len(model.seen) == 2 and not model.errors
        assert rack["id"] in model.seen[0]["messages"][0]["content"]
        assert foreign_cube["id"] not in json.dumps(model.seen)
        assert crate["id"] not in json.dumps(model.seen[0])
        assert project.get(path + "/scene-diff").json()["state"] == "none"
        assert project.get("/scene-objects").json() == scene


def test_pinned_provider_rejects_oversized_graph_with_hidden_duplicate(editor):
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
        item = project.mutate(
            "POST", CREATE, 201, json=note("Inspect oversized graph", position=[0, 0, 0])
        ).json()
        path = pin_thread(item["pin"]["id"])
        saved = wait_for(
            lambda result: len(result["messages"]) == 2, lambda: project.get(path).json()
        )
        assert saved["messages"][-1]["text"] == "The complete graph is too large to inspect."
        assert len(model.seen) == 2 and not model.errors
        outputs = [m["content"] for m in model.seen[1]["messages"] if m["role"] == "tool"]
        assert len(outputs) == 1 and all(target not in outputs[0] for target in targets)
        assert project.get(path + "/scene-diff").json()["state"] == "none"
        assert not any(m["is_solution"] for m in saved["messages"])
        assert project.get("/scene-objects").json() == original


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
