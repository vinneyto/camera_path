"""Run inside the container with only loopback networking and fixture credentials."""

import json
import os
import sqlite3
import subprocess
import sys
import time
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.error import URLError
from urllib.request import Request, urlopen
from uuid import uuid4

MODEL = "cp-image-smoke"
COMMENT = "Hide the cube"
TOOLS = ("read_thread", "read_scene", "create_proposal")
BASE = "http://127.0.0.1:8000"


def api(path, *, body=None, token=None, etag=None, expected=200):
    headers = {"Content-Type": "application/json"} if body is not None else {}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if etag:
        headers["If-Match"] = etag
    request = Request(BASE + path, json.dumps(body).encode() if body is not None else None, headers)
    with urlopen(request, timeout=5) as response:
        assert response.status == expected
        return response.headers, json.load(response)


def jobs():
    with closing(sqlite3.connect("/data/camera_path.sqlite3")) as db:
        return db.execute("SELECT message_id, state FROM hermes_comment_jobs").fetchall()


class ModelHandler(BaseHTTPRequestHandler):
    def do_POST(self):
        try:
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if self.path == "/api/show":
                assert request == {"name": MODEL}
                self.send_error(404)
                return
            assert self.path == "/v1/chat/completions" and request["model"] == MODEL
            assert self.headers["Authorization"] == "Bearer disposable-provider-key"
            assert sorted(tool["function"]["name"] for tool in request["tools"]) == sorted(TOOLS)
            outputs = [
                json.loads(msg["content"]) for msg in request["messages"] if msg["role"] == "tool"
            ]
            stage = len(outputs)
            assert all(item["ok"] for item in outputs)
            if stage > 0:
                assert outputs[0]["result"]["message"]["text"] == COMMENT
            if stage > 1:
                (cube,) = outputs[1]["result"]["placements"]
                assert cube["visible"] and cube["id"] == self.server.operation["object_id"]
            if stage == 3:
                assert outputs[2]["result"]["operations"] == [self.server.operation]
            result = {"role": "assistant", "content": "{}"}
            if stage < 3:
                args = (
                    {"operations": [self.server.operation], "summary": COMMENT}
                    if stage == 2
                    else {}
                )
                call = {
                    "id": f"fixture-{stage}",
                    "type": "function",
                    "function": {"name": TOOLS[stage], "arguments": json.dumps(args)},
                }
                result.update(content=None, tool_calls=[call])
                if request.get("stream"):
                    call["index"] = 0
            stream = request.get("stream")
            choice = {"index": 0, "finish_reason": "tool_calls" if stage < 3 else "stop"}
            choice["delta" if stream else "message"] = result
            response = json.dumps(
                {
                    "id": "fixture",
                    "created": 1,
                    "model": MODEL,
                    "object": "chat.completion.chunk" if stream else "chat.completion",
                    "choices": [choice],
                }
            )
            body = (f"data: {response}\n\ndata: [DONE]\n\n" if stream else response).encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream" if stream else "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            self.server.stages.append(stage)
        except Exception as error:
            self.server.errors.append(repr(error))
            self.send_error(500)


def main(mode):
    assert os.getuid() == 10001
    runtime = Path(os.environ["CAMERA_PATH_HERMES_COMMENT_RUNTIME_DIR"])
    integration = Path(os.environ["CAMERA_PATH_HERMES_COMMENT_INTEGRATION_DIR"])
    for path in (runtime, runtime / "uv.lock", integration, integration / "profile.json"):
        assert path.exists() and not os.access(path, os.W_OK), path
    for path in (runtime / ".env", Path.home() / ".hermes", Path.cwd() / ".env"):
        assert not path.exists() and not path.is_symlink(), path
    version = subprocess.check_output([runtime / ".venv/bin/python", "-V"], text=True).strip()
    assert version == "Python 3.14.9", version
    # The enabled application attests a cold, root-owned Hermes checkout first.
    readiness_deadline = time.monotonic() + 90
    while time.monotonic() < readiness_deadline:
        try:
            assert api("/health")[1] == {"status": "ok"}
            break
        except URLError:
            time.sleep(0.5)
    else:
        raise AssertionError("Camera Path's image CMD did not become healthy")
    token = api(
        "/api/v1/auth/login",
        body={"username": "smoke@example.com", "password": "disposable smoke password"},
    )[1]["access_token"]
    project = api("/api/v1/projects", body={"name": mode}, token=token, expected=201)[1]
    path = f"/api/v1/projects/{project['id']}"

    def mutate(suffix, body):
        revision = api(path, token=token)[0]["ETag"]
        return api(path + suffix, body=body, token=token, etag=revision, expected=201)[1]

    def submit():
        return mutate(
            "/comment-pins/thread",
            {"client_message_id": str(uuid4()), "text": COMMENT, "position": [0, 0, 0]},
        )

    assert jobs() == []
    if mode == "default":
        assert "CAMERA_PATH_HERMES_COMMENT_ENABLED" not in os.environ
        submit()
        assert jobs() == []
        print("Default image CMD: authenticated comment saved with no Hermes job")
        return

    cube = mutate("/scene-objects", {"primitive": '{"type":"cube"}'})
    with ThreadingHTTPServer(("127.0.0.1", 8081), ModelHandler) as model:
        model.errors, model.stages = [], []
        model.operation = {
            "op": "update_model",
            "object_id": cube["id"],
            "changes": {"visible": False},
        }
        serving = Thread(target=model.serve_forever)
        serving.start()
        try:
            item = submit()
            deadline = time.monotonic() + 50
            while True:
                rows = jobs()
                if rows and rows[0][1] == "saved":
                    break
                assert time.monotonic() < deadline and not model.errors, (rows, model.errors)
                assert not rows or rows[0][1] in {"queued", "starting", "running", "published"}, (
                    rows,
                    model.stages,
                )
                time.sleep(0.1)
            thread = path + f"/comment-pins/{item['pin']['id']}/thread"
            draft = api(thread + "/scene-diff", token=token)[1]
            assert draft["state"] == "draft" and draft["operations"] == [model.operation]
            assert api(path + "/scene-objects", token=token)[1] == [cube]
            assert jobs() == [(item["message"]["id"], "saved")], jobs()
            # Proposal readback can precede the worker's final provider turn.
            while model.stages != [0, 1, 2, 3]:
                assert time.monotonic() < deadline and not model.errors, model.stages
                time.sleep(0.1)
        finally:
            model.shutdown()
            serving.join()
    print("Enabled image CMD: pinned worker saved one unapplied draft; scene unchanged")


if __name__ == "__main__":
    main(sys.argv[1])
