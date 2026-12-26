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
COMMENT = "What color do you suggest?"
REPLY = "What mood do you want?"
FOLLOW = "Something warm."
CONTINUATION = "Try warm white."
TOOLS = {"create_proposal", "query_scene_objects"}
BASE = "http://127.0.0.1:8000"


def api(path, *, body=None, token=None, etag=None, expected=200):
    headers = {"Content-Type": "application/json"} if body is not None else {}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if etag:
        headers["If-Match"] = etag
    request = Request(
        BASE + path, json.dumps(body).encode() if body is not None else None, headers
    )
    with urlopen(request, timeout=5) as response:
        assert response.status == expected
        return response.headers, json.load(response)


def intake():
    with closing(sqlite3.connect("/data/camera_path.sqlite3")) as db:
        assert (
            db.execute(
                "SELECT 1 FROM sqlite_schema WHERE name='hermes_comment_jobs'"
            ).fetchone()
            is None
        )
        assert db.execute(
            "SELECT COUNT(*) FROM comment_messages WHERE hermes_pending"
        ).fetchone() == (0,)
        assert db.execute(
            "SELECT COUNT(*) FROM comment_pins WHERE hermes_turn_message_id IS NOT NULL"
        ).fetchone() == (0,)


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
            assert {tool["function"]["name"] for tool in request["tools"]} == TOOLS
            assert len(request["tools"]) == len(TOOLS)
            assert not any(m["role"] == "tool" for m in request["messages"])
            messages = [
                (m["role"], m["content"])
                for m in request["messages"]
                if m["role"] != "system"
            ]
            if messages == [("user", COMMENT)]:
                reply = REPLY
            else:
                assert messages == [
                    ("user", COMMENT),
                    ("assistant", REPLY),
                    ("user", FOLLOW),
                ]
                reply = CONTINUATION
            result = {"role": "assistant", "content": reply}
            stream = request.get("stream")
            choice = {"index": 0, "finish_reason": "stop"}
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
            body = (
                f"data: {response}\n\ndata: [DONE]\n\n" if stream else response
            ).encode()
            self.send_response(200)
            self.send_header(
                "Content-Type", "text/event-stream" if stream else "application/json"
            )
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            self.server.replies.append(reply)
        except Exception as error:  # noqa: BLE001 - Surface fixture failures to the smoke driver.
            self.server.errors.append(repr(error))
            self.send_error(500)


def main(mode):
    assert os.getuid() == 10001
    runtime = Path(os.environ["CAMERA_PATH_HERMES_COMMENT_RUNTIME_DIR"])
    integration = Path(os.environ["CAMERA_PATH_HERMES_COMMENT_INTEGRATION_DIR"])
    for path in (
        runtime,
        runtime / "uv.lock",
        integration,
        integration / "profile.json",
    ):
        assert path.exists() and not os.access(path, os.W_OK), path
    for path in (runtime / ".env", Path.home() / ".hermes", Path.cwd() / ".env"):
        assert not path.exists() and not path.is_symlink(), path
    version = subprocess.check_output(
        [runtime / ".venv/bin/python", "-V"], text=True
    ).strip()
    assert version == "Python 3.14.9", version
    # The enabled application verifies a cold, root-owned Hermes checkout first.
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
        return api(path + suffix, body=body, token=token, etag=revision, expected=201)[
            1
        ]

    def submit():
        return mutate(
            "/comment-pins/thread",
            {"client_message_id": str(uuid4()), "text": COMMENT, "position": [0, 0, 0]},
        )

    intake()
    if mode == "default":
        assert "CAMERA_PATH_HERMES_COMMENT_ENABLED" not in os.environ
        item = submit()
        thread = path + f"/comment-pins/{item['pin']['id']}/thread"
        assert api(thread, token=token)[1]["messages"] == [item["message"]]
        intake()
        print("Default image CMD: authenticated comment saved with no Hermes input")
        return

    cube = mutate("/scene-objects", {"primitive": '{"type":"cube"}'})
    with ThreadingHTTPServer(("127.0.0.1", 8081), ModelHandler) as model:
        model.errors, model.replies = [], []
        serving = Thread(target=model.serve_forever)
        serving.start()
        try:
            item = submit()
            thread_route = f"/comment-pins/{item['pin']['id']}/thread"
            thread = path + thread_route

            def wait_messages(length):
                deadline = time.monotonic() + 75
                while True:
                    saved = api(thread, token=token)[1]
                    if len(saved["messages"]) == length:
                        break
                    assert time.monotonic() < deadline and not model.errors, (
                        saved,
                        model.errors,
                    )
                    time.sleep(0.1)
                assert saved["pin"]["status"] == "not_in_progress"
                reply = saved["messages"][-1]
                assert (
                    reply["author_kind"] == "local_agent" and not reply["is_solution"]
                )
                assert reply["author_id"] == item["message"]["author_id"]
                return [m["text"] for m in saved["messages"]]

            assert wait_messages(2) == [COMMENT, REPLY]
            mutate(thread_route, {"client_message_id": str(uuid4()), "text": FOLLOW})
            assert wait_messages(4) == [COMMENT, REPLY, FOLLOW, CONTINUATION]
            assert api(thread + "/scene-diff", token=token)[1]["state"] == "none"
            assert api(path + "/scene-objects", token=token)[1] == [cube]
            assert model.replies == [REPLY, CONTINUATION] and not model.errors
            intake()
        finally:
            model.shutdown()
            serving.join()
    print("Enabled image CMD: pinned worker answered and continued; scene unchanged")


if __name__ == "__main__":
    main(sys.argv[1])
