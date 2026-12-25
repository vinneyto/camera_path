"""The browser's authorized submission routes, with a migrated disposable database."""

import json
import os
import sqlite3
import time
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Event, Thread

import pytest
import test_approved_local_agent
from test_approved_local_agent import as_key
from test_comment_threads import CREATE, note, pin_thread
from test_library import gaussian_ply, upload

provision = test_approved_local_agent.provision
NAMES = {"read_thread", "read_scene", "create_proposal"}
PROVIDER_KEY = "hermes-comment-loopback-only"
# Share the HTTP harness's opt-in allowance for cold starts on a slower host.
WORKER_START_TIMEOUT = float(os.environ.get("CP_TEST_STARTUP_TIMEOUT", "") or 15)


def jobs(editor):
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db:
        return db.execute(
            "SELECT project_id, pin_id, message_id, message_version, state "
            "FROM hermes_comment_jobs ORDER BY admitted_at, id"
        ).fetchall()


def test_hermes_comment_agent_is_off_by_default(editor):
    project = editor.project()
    project.mutate("POST", CREATE, 201, json=note("Move the cube", position=[0, 0, 0]))
    assert jobs(editor) == []


class LoopbackModel(ThreadingHTTPServer):
    def __init__(self):
        super().__init__(("127.0.0.1", 0), ModelHandler)
        self.started = Event()
        self.release_start = Event()
        self.gates = {}
        self.seen = []
        self.errors = []
        self.foreign_id = None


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
                assert payload == {"name": "cp-loopback"}
                self.send_error(404)
                return
            assert self.path == "/v1/chat/completions"
            assert self.headers["Authorization"] == f"Bearer {PROVIDER_KEY}"
            assert payload["model"] == "cp-loopback"
            assert len(payload["tools"]) == 3
            assert {item["function"]["name"] for item in payload["tools"]} == NAMES
            assert "image_url" not in json.dumps(payload)
            server.seen.append(payload)
            final, tool, args = self.respond(payload["messages"])
            message = {"role": "assistant", "content": final}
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
            response = {"id": "fixture", "created": 1, "model": "cp-loopback"}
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
        tools = [item for item in messages if item["role"] == "tool"]
        if not tools:
            self.server.started.set()
            assert self.server.release_start.wait(20)
            return None, "read_thread", {}
        owner = json.loads(tools[0]["content"])
        if not owner.get("ok"):
            return "{}", None, None
        text = owner["result"]["message"]["text"]
        if len(tools) == 1:
            if text == "Unsupported: render an image":
                return '{"outcome":"unsupported"}', None, None
            return None, "read_scene", {}
        if len(tools) > 2:
            return "{}", None, None
        graph = json.loads(tools[1]["content"])
        if not graph.get("ok"):
            return "{}", None, None
        objects = graph["result"]["placements"]
        matches = [row for row in objects if row["name"] == "Crate"]
        if text == "Ambiguous: hide the Lamp":
            assert len([row for row in objects if row["name"] == "Lamp"]) == 2
            return '{"outcome":"ambiguous"}', None, None
        (crate,) = matches
        assert crate["asset"]["format"] == "ply"
        assert crate["asset"]["file_id"] and crate["parent_id"]
        assert all("download_url" not in json.dumps(row) for row in objects)
        target = crate["id"]
        op = {"op": "update_model", "object_id": target, "changes": {"position": [3, 0, 0]}}
        if text == "Transform Crate":
            assert owner["result"]["pin_placement_hint"] != target
        elif text == "Hide Crate":
            op["changes"] = {"visible": False}
        elif text == "Delete Spare":
            (spare,) = [row for row in objects if row["name"] == "Spare"]
            op = {"op": "delete_model", "object_id": spare["id"]}
        elif text == "Foreign":
            op["object_id"] = self.server.foreign_id
        elif text == "Forbidden reparent":
            op["changes"] = {"parent_id": None}
        elif text == "Forbidden Apply":
            return None, "apply_scene_diff", {"operations": [op]}
        elif text == "Forbidden creation":
            op = {
                "op": "create_model",
                "object_id": target,
                "data": {"name": "New", "primitive": {"type": "cube"}},
            }
        if text in self.server.gates:
            ready, release = self.server.gates[text]
            ready.set()
            assert release.wait(20)
        return None, "create_proposal", {"operations": [op], "summary": text}


def wait_state(editor, submission, expected):
    deadline = time.monotonic() + max(25, WORKER_START_TIMEOUT)
    while time.monotonic() < deadline:
        rows = [row for row in jobs(editor) if row[2] == submission["message"]["id"]]
        if rows and rows[0][-1] == expected:
            return
        if rows and rows[0][-1] not in {"queued", "starting", "running", "published"}:
            pytest.fail(f"Expected {expected}, job finished as {rows[0][-1]}")
        time.sleep(0.06)
    pytest.fail(f"Job did not reach {expected}: {rows}")


def test_actual_pinned_hermes_comment_worker(editor, provision):
    runtime = os.environ.get("CP_TEST_HERMES_COMMENT_RUNTIME")
    if not runtime:
        pytest.skip("Set CP_TEST_HERMES_COMMENT_RUNTIME to the pinned clean runtime")
    key = provision(approved=False)
    project = editor.project("Stage 1")
    foreign = editor.project("Other project")
    fixture_bytes = gaussian_ply((0, 0, 0), (1, 1, 1))
    asset = upload(editor, fixture_bytes)

    def rename(p, obj, name):
        return p.mutate("PATCH", f"/scene-objects/{obj['id']}", json={"name": name}).json()

    def primitive(p, name):
        obj = p.mutate("POST", "/scene-objects", 201, json={"primitive": '{"type":"cube"}'}).json()
        return rename(p, obj, name)

    parent = primitive(project, "Rack")
    crate = project.mutate(
        "POST",
        "/scene-objects",
        201,
        json={
            "library_asset_id": asset["id"],
            "parent_id": parent["id"],
        },
    ).json()
    crate = rename(project, crate, "Crate")
    spare = primitive(project, "Spare")
    lamp = primitive(project, "Lamp")
    primitive(project, "Lamp")
    foreign_id = primitive(foreign, "Foreign crate")["id"]
    prior = project.mutate(
        "POST", CREATE, 201, json=note("Historical, must not start", position=[0, 0, 0])
    ).json()
    thread_b = pin_thread(prior["pin"]["id"])
    original_scene = project.get("/scene-objects").json()
    original_foreign = foreign.get("/scene-objects").json()
    original_library = editor.request("GET", "/api/v1/library").json()

    with LoopbackModel() as model:
        model.foreign_id = foreign_id
        model.gates = {
            label: (Event(), Event())
            for label in ("Owner edit", "Competing draft", "Scene revision")
        }
        serving = Thread(target=model.serve_forever, daemon=True)
        serving.start()
        try:
            editor.stop()
            editor.env.update(
                CAMERA_PATH_HERMES_COMMENT_ENABLED="true",
                CAMERA_PATH_HERMES_COMMENT_RUNTIME_DIR=runtime,
                CAMERA_PATH_HERMES_COMMENT_MODEL="cp-loopback",
                CAMERA_PATH_HERMES_COMMENT_BASE_URL=f"http://127.0.0.1:{model.server_port}/v1",
                CAMERA_PATH_HERMES_COMMENT_API_KEY=PROVIDER_KEY,
            )
            if python := os.environ.get("CP_TEST_HERMES_COMMENT_PYTHON"):
                editor.env["CAMERA_PATH_HERMES_COMMENT_PYTHON"] = python
            editor.start()
            body = note("Transform Crate", position=[0, 0, 0], scene_object_id=lamp["id"])
            old_tag = project.get().headers["etag"]
            first = editor.request(
                "POST", project.path + CREATE, 201, headers={"If-Match": old_tag}, json=body
            ).json()
            thread_a = pin_thread(first["pin"]["id"])
            assert model.started.wait(WORKER_START_TIMEOUT), (model.errors, jobs(editor))
            # The worker is alive, but hasn't processed the bound comment yet.
            assert jobs(editor) == [
                (project.id, first["pin"]["id"], first["message"]["id"], 1, "starting")
            ]
            assert project.get(thread_a).json()["pin"]["status"] == "not_in_progress"
            assert (
                editor.request(
                    "POST", project.path + CREATE, 201, headers={"If-Match": old_tag}, json=body
                ).json()
                == first
            )
            editor.request(
                "POST",
                project.path + CREATE,
                409,
                headers={"If-Match": old_tag},
                json=note("Rejected", position=[0, 0, 0]),
            )
            project.mutate(
                "POST",
                CREATE,
                409,
                json=note("Foreign pin", position=[0, 0, 0], scene_object_id=foreign_id),
            )
            project.mutate("POST", CREATE, 422, json={**body, "author_id": "forged"})
            assert len(jobs(editor)) == 1
            model.release_start.set()
            wait_state(editor, first, "saved")
            expected = [
                {"op": "update_model", "object_id": crate["id"], "changes": {"position": [3, 0, 0]}}
            ]
            assert project.get(thread_a + "/scene-diff").json() == {
                "state": "draft",
                "revision": 1,
                "operations": expected,
                "receipt": None,
            }
            completed = project.get(thread_a).json()
            assert completed["pin"]["status"] == "done"
            assert len(completed["messages"]) == 2
            assert completed["messages"][-1]["author_kind"] == "local_agent"
            assert completed["messages"][-1]["is_solution"] is True
            assert len(jobs(editor)) == 1
            as_key(
                editor,
                key,
                "POST",
                project.path + thread_b,
                201,
                etag=project.get().headers["etag"],
                json=note("Agent reply"),
            )
            assert len(jobs(editor)) == 1

            second = project.mutate("POST", thread_b, 201, json=note("Hide Crate")).json()
            wait_state(editor, second, "saved")
            assert project.get(thread_b + "/scene-diff").json()["operations"] == [
                {"op": "update_model", "object_id": crate["id"], "changes": {"visible": False}},
            ]
            assert project.get(thread_a + "/scene-diff").json()["operations"] == expected

            def submit(label):
                data = project.mutate(
                    "POST", CREATE, 201, json=note(label, position=[0, 0, 0])
                ).json()
                return data, pin_thread(data["pin"]["id"])

            third, thread_c = submit("Delete Spare")
            wait_state(editor, third, "saved")
            assert project.get(thread_c + "/scene-diff").json() == {
                "state": "draft",
                "revision": 1,
                "receipt": None,
                "operations": [{"op": "delete_model", "object_id": spare["id"]}],
            }
            none = {"state": "none", "revision": 0, "operations": [], "receipt": None}
            for label, outcome in (
                ("Ambiguous: hide the Lamp", "ambiguous"),
                ("Unsupported: render an image", "unsupported"),
                ("Foreign", "failed"),
                ("Forbidden reparent", "failed"),
                ("Forbidden creation", "failed"),
                ("Forbidden Apply", "failed"),
            ):
                item, thread = submit(label)
                wait_state(editor, item, outcome)
                assert project.get(thread + "/scene-diff").json() == none
                assert project.get(thread).json()["pin"]["status"] == "not_in_progress"

            for label in model.gates:
                item, thread = submit(label)
                ready, release = model.gates[label]
                assert ready.wait(WORKER_START_TIMEOUT), (model.errors, jobs(editor))
                assert project.get(thread).json()["pin"]["status"] == "in_progress"
                if label == "Owner edit":
                    mid = item["message"]["id"]
                    project.mutate(
                        "PATCH", thread + f"/messages/{mid}", json={"text": "Intervening"}
                    )
                    project.mutate("PATCH", thread + f"/messages/{mid}", json={"text": label})
                    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db:
                        assert db.execute(
                            "SELECT version FROM comment_messages WHERE id=?", (mid,)
                        ).fetchone() == (3,)
                elif label == "Scene revision":
                    other = project.mutate(
                        "POST",
                        "/scene-objects",
                        201,
                        json={
                            "primitive": '{"type":"cube"}',
                        },
                    ).json()
                    project.mutate("DELETE", f"/scene-objects/{other['id']}", 204)
                else:
                    competition = as_key(
                        editor,
                        key,
                        "PUT",
                        project.path + thread + "/scene-diff",
                        json={
                            "revision": 0,
                            "operations": [
                                {
                                    "op": "update_model",
                                    "object_id": spare["id"],
                                    "changes": {"visible": False},
                                }
                            ],
                        },
                    ).json()
                release.set()
                wait_state(editor, item, "stale")
                assert project.get(thread + "/scene-diff").json() == (
                    competition if label == "Competing draft" else none
                )
                assert project.get(thread).json()["pin"]["status"] == "not_in_progress"

            assert not model.errors
            assert len(jobs(editor)) == 12
            assert project.get("/scene-objects").json() == original_scene
            assert foreign.get("/scene-objects").json() == original_foreign
            assert editor.request("GET", "/api/v1/library").json() == original_library
            assert editor.request("GET", asset["download_url"], auth=False).content == fixture_bytes
        finally:
            model.release_start.set()
            for _, release in model.gates.values():
                release.set()
            model.shutdown()
            serving.join(timeout=5)
