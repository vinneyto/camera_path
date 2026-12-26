"""Exercise the stock pinned AIAgent through the launcher and inherited socket.

Only the external provider and Camera Path's end of the private socket are
fixtures. The HTTP API, scene permissions and storage are tested separately.
"""

import json
import os
import socket
import subprocess
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

import pytest

INTEGRATION = Path(__file__).resolve().parents[2] / "integrations/hermes-comment-agent"
MODEL = "cp-transport-fixture"
KEY = "cp-transport-fixture-key"
PLAIN_REPLY = "Which placement should I inspect?"
FINAL_REPLY = "The proposal is ready for review."
QUERY = "query_scene_objects"
PROPOSE = "create_proposal"
NAMES = {QUERY, PROPOSE}
CHAT = "chat_completions"
RESPONSES = "codex_responses"
PATHS = {CHAT: "/v1/chat/completions", RESPONSES: "/v1/responses"}
CONVERSATION = {"message": "Move the crate", "prior_messages": [], "pin_placement_hint": "other"}
DISCOVERY = {"name": "Crate", "limit": 1}
DETAILS = {"parent_id": None, "ids": ["crate-2"], "fields": ["position", "visible"]}
PROPOSAL = {
    "summary": "Move the crate",
    "operations": [
        {"op": "update_model", "object_id": "crate-2", "changes": {"position": [2, 0, 0]}}
    ],
}
BASE = {"id": "crate-2", "name": "Crate", "parent_id": None}


def page(*rows):
    return {"ok": True, "result": {"objects": list(rows), "has_more": False, "next_cursor": None}}


DISCOVERY_RESULT = page(BASE)
DETAILS_RESULT = page({**BASE, "position": [0, 0, 0], "visible": True})
PROPOSAL_RESULT = {"ok": True, "result": {"version_id": "pending-example"}}


def results_from(mode, body):
    if mode == CHAT:
        return [json.loads(row["content"]) for row in body["messages"] if row["role"] == "tool"]
    return [
        json.loads(row["output"])
        for row in body["input"]
        if row.get("type") == "function_call_output"
    ]


def chat_reply(index, *, text=None, tool=None, args=None):
    message = {"role": "assistant", "content": text}
    if tool is not None:
        message["tool_calls"] = [
            {
                "id": f"call_{index}",
                "type": "function",
                "function": {"name": tool, "arguments": json.dumps(args)},
            }
        ]
    else:
        message["reasoning_content"] = "Fixture reasoning is not the final reply."
    return {
        "id": f"chatcmpl_{index}",
        "object": "chat.completion",
        "created": 1,
        "model": MODEL,
        "choices": [
            {"index": 0, "message": message, "finish_reason": "tool_calls" if tool else "stop"}
        ],
        "usage": {"prompt_tokens": 9, "completion_tokens": 5, "total_tokens": 14},
    }


def responses_reply(index, *, text=None, tool=None, args=None, model=MODEL):
    if tool is not None:
        item = {
            "type": "function_call",
            "id": f"fc_{index}",
            "call_id": f"call_{index}",
            "name": tool,
            "arguments": json.dumps(args),
            "status": "completed",
        }
    else:
        item = {
            "type": "message",
            "role": "assistant",
            "id": f"msg_{index}",
            "status": "completed",
            "content": [{"type": "output_text", "text": text, "annotations": []}],
        }
    response = {
        "id": f"resp_{index}",
        "object": "response",
        "status": "completed",
        "model": model,
        "created_at": 1,
        "output": [item],
        "parallel_tool_calls": False,
        "usage": {"input_tokens": 9, "output_tokens": 5, "total_tokens": 14},
    }
    events = [
        {
            "type": "response.output_item.done",
            "sequence_number": 1,
            "output_index": 0,
            "item": item,
        },
        {"type": "response.completed", "sequence_number": 2, "response": response},
    ]
    return "".join(
        f"event: {event['type']}\ndata: {json.dumps(event)}\n\n" for event in events
    ).encode()


class ProtocolHandler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        fixture = self.server
        try:
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if self.path == "/api/show":
                # Pinned Hermes may check for Ollama on a loopback custom base.
                assert request == {"name": MODEL}
                self.send_error(404)
                return
            fixture.paths.append(self.path)
            assert self.path == PATHS[fixture.mode]
            assert self.headers["Authorization"] == f"Bearer {KEY}"
            assert request["model"] == MODEL
            if fixture.mode == CHAT:
                tools = [entry["function"] for entry in request["tools"]]
                assert not request.get("stream")
            else:
                tools = request["tools"]
                assert request["stream"] is True
                assert request["store"] is False
            assert {entry["name"] for entry in tools} == NAMES and len(tools) == 2
            assert all(entry["strict"] is False for entry in tools)
            query = next(entry["parameters"] for entry in tools if entry["name"] == QUERY)
            proposal = next(entry["parameters"] for entry in tools if entry["name"] == PROPOSE)
            assert query["required"] == [] and query["additionalProperties"] is False
            id_schema, null_schema = query["properties"]["parent_id"]["anyOf"]
            assert id_schema["type"] == "string"
            assert null_schema == {"$ref": "#/$defs/root_parent"}
            assert query["$defs"]["root_parent"] == {"type": "null"}
            assert sorted(proposal["required"]) == ["operations", "summary"]
            outputs = results_from(fixture.mode, request)
            fixture.seen.append(outputs)
            if fixture.unauthorized:
                self.send_error(401, "Synthetic credential rejected")
                return
            reply = fixture.reply(outputs)
            index = len(fixture.seen)
            if fixture.mode == CHAT:
                body = json.dumps(chat_reply(index, **reply)).encode()
                content_type = "application/json"
            else:
                body = responses_reply(index, **reply)
                content_type = "text/event-stream"
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except Exception as error:
            fixture.errors.append(repr(error))
            self.send_error(400)


@contextmanager
def provider(mode, reply, *, unauthorized=False):
    with ThreadingHTTPServer(("127.0.0.1", 0), ProtocolHandler) as server:
        server.mode = mode
        server.reply = reply
        server.unauthorized = unauthorized
        server.errors, server.paths, server.seen = [], [], []
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield server
        finally:
            server.shutdown()
            thread.join()


@pytest.fixture(scope="module")
def pinned_runtime():
    directory = os.environ.get("CP_TEST_HERMES_COMMENT_RUNTIME")
    if not directory:
        pytest.skip("Set CP_TEST_HERMES_COMMENT_RUNTIME to the pinned clean runtime")
    runtime = Path(directory).resolve(strict=True)
    python = Path(
        os.environ.get("CP_TEST_HERMES_COMMENT_PYTHON", runtime / ".venv/bin/python")
    ).absolute()
    upstream, revision = (INTEGRATION / "runtime.lock").read_text().splitlines()
    git = ["git", "-c", "core.fsmonitor=false", "--no-optional-locks", "-C", str(runtime)]
    assert subprocess.check_output([*git, "rev-parse", "HEAD"], text=True).strip() == revision
    assert (
        subprocess.check_output([*git, "remote", "get-url", "origin"], text=True).strip()
        == upstream
    )
    assert not subprocess.check_output([*git, "status", "--porcelain", "--untracked-files=all"])
    assert not (runtime / ".env").exists() and not (runtime / ".env").is_symlink()
    assert python.is_file()
    return runtime, python


def launcher_turn(pinned_runtime, folder, server, turn_handler):
    runtime, python = pinned_runtime
    launcher = [str(python), "-IB", str(INTEGRATION / "launch.py")]
    provider_env = {
        "CAMERA_PATH_HERMES_COMMENT_PROVIDER": "custom",
        "CAMERA_PATH_HERMES_COMMENT_API_MODE": server.mode,
        "CAMERA_PATH_HERMES_COMMENT_MODEL": MODEL,
        "CAMERA_PATH_HERMES_COMMENT_API_KEY": KEY,
        "CAMERA_PATH_HERMES_COMMENT_BASE_URL": f"http://127.0.0.1:{server.server_port}/v1",
    }
    assert (
        subprocess.run(
            [*launcher, "--check-provider"], cwd=folder, env=provider_env, timeout=5
        ).returncode
        == 0
    )
    parent, child = socket.socketpair()
    read_fd, write_fd = os.pipe()
    with parent, child, os.fdopen(read_fd, "rb") as lifetime, os.fdopen(write_fd, "wb") as owner:
        parent.settimeout(45)
        with subprocess.Popen(
            [
                *launcher,
                str(runtime),
                str(child.fileno()),
                str(read_fd),
                str(time.monotonic_ns() + 40_000_000_000),
            ],
            cwd=folder,
            env={
                **provider_env,
                "PATH": os.defpath,
                "LANG": "C.UTF-8",
                "HOME": str(folder),
                "TMPDIR": str(folder),
                "HERMES_HOME": str(folder / "home"),
                "HERMES_INSTALL_STATE_DIR": str(folder / "install"),
                "HERMES_DISABLE_LAZY_INSTALLS": "1",
            },
            pass_fds=(child.fileno(), lifetime.fileno()),
            start_new_session=True,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        ) as process:
            child.close()
            lifetime.close()
            frames = []
            try:
                with parent.makefile("rwb") as ipc:
                    ipc.write((json.dumps({"conversation": CONVERSATION}) + "\n").encode())
                    ipc.flush()
                    for raw in ipc:
                        frame = json.loads(raw)
                        frames.append(frame)
                        if "done" in frame:
                            break
                        assert set(frame) == {"tool", "args"}
                        ipc.write((json.dumps(turn_handler(frame)) + "\n").encode())
                        ipc.flush()
                output = process.communicate(timeout=5)
                assert process.returncode == 0, (output, server.errors)
                assert not server.errors
            finally:
                owner.close()
    return frames


def no_tool(frame):
    pytest.fail(f"Unexpected application tool call: {frame}")


def test_pinned_resolver_selects_direct_openai_api_key_without_network(pinned_runtime, tmp_path):
    runtime, python = pinned_runtime
    # Verify the real resolver with the direct route and a dummy credential.
    # Landlock permits only port 1 in this probe; no inference client is created.
    probe = """
import json, os, runpy, sys
from pathlib import Path
integration, runtime = map(Path, sys.argv[1:])
route = runpy.run_path(str(integration / 'launch.py'))['ProviderRoute'].load()
home = Path(os.environ['HERMES_HOME'])
home.mkdir()
(home / 'config.yaml').write_text(json.dumps(route.hermes_config()))
sys.path.insert(0, str(integration))
from containment import contain
sys.path.pop(0)
sys.path.insert(0, str(runtime))
contain(runtime, Path.cwd(), integration, 1)
resolved = route.resolve()
assert resolved['provider'] == 'openai-api'
assert resolved['api_mode'] == 'codex_responses'
assert resolved['api_key'] == 'cp-transport-fixture-key'
assert resolved['source'] == 'explicit'
"""
    result = subprocess.run(
        [str(python), "-IB", "-c", probe, str(INTEGRATION), str(runtime)],
        cwd=tmp_path,
        env={
            "PATH": os.defpath,
            "HOME": str(tmp_path),
            "TMPDIR": str(tmp_path),
            "HERMES_HOME": str(tmp_path / "home"),
            "HERMES_INSTALL_STATE_DIR": str(tmp_path / "install"),
            "HERMES_DISABLE_LAZY_INSTALLS": "1",
            "CAMERA_PATH_HERMES_COMMENT_BASE_URL": "https://api.openai.com/v1",
            "CAMERA_PATH_HERMES_COMMENT_MODEL": "gpt-5",
            "CAMERA_PATH_HERMES_COMMENT_API_KEY": KEY,
        },
        capture_output=True,
        timeout=40,
    )
    assert result.returncode == 0, result.stderr.decode()


@pytest.mark.parametrize("mode", [CHAT, RESPONSES])
def test_real_worker_plain_reply_and_no_ipc_tool_calls(pinned_runtime, tmp_path, mode):
    def respond(outputs):
        assert outputs == []
        return {"text": PLAIN_REPLY}

    with provider(mode, respond) as server:
        assert launcher_turn(pinned_runtime, tmp_path, server, no_tool) == [{"done": PLAIN_REPLY}]
        assert server.paths == [PATHS[mode]]


@pytest.mark.parametrize("mode", [CHAT, RESPONSES])
def test_real_worker_queries_then_creates_proposal_over_plain_ipc(pinned_runtime, tmp_path, mode):
    def respond(outputs):
        if not outputs:
            return {"tool": QUERY, "args": {"project_id": "foreign"}}
        # The closed strict registry rejects this wrong top-level name before IPC.
        assert outputs[0]["error_type"] == "invalid_arguments"
        assert "not a parameter" in outputs[0]["error"]
        if len(outputs) == 1:
            return {"tool": QUERY, "args": DISCOVERY}
        assert outputs[1] == DISCOVERY_RESULT
        if len(outputs) == 2:
            return {"tool": QUERY, "args": DETAILS}
        assert outputs[2] == DETAILS_RESULT
        if len(outputs) == 3:
            return {"tool": PROPOSE, "args": PROPOSAL}
        assert outputs[3:] == [PROPOSAL_RESULT]
        return {"text": FINAL_REPLY}

    exchanges = [
        ({"tool": QUERY, "args": DISCOVERY}, DISCOVERY_RESULT),
        ({"tool": QUERY, "args": DETAILS}, DETAILS_RESULT),
        ({"tool": PROPOSE, "args": PROPOSAL}, PROPOSAL_RESULT),
    ]
    expected = iter(exchanges)

    def handle(frame):
        request, response = next(expected)
        assert frame == request
        return response

    with provider(mode, respond) as server:
        frames = launcher_turn(pinned_runtime, tmp_path, server, handle)
        assert frames == [frame for frame, _ in exchanges] + [{"done": FINAL_REPLY}]
        assert server.paths == [PATHS[mode]] * 5


@pytest.mark.parametrize("mode", [CHAT, RESPONSES])
def test_real_worker_rejected_key_does_not_change_api_mode(pinned_runtime, tmp_path, mode):
    with provider(mode, no_tool, unauthorized=True) as server:
        frames = launcher_turn(pinned_runtime, tmp_path, server, no_tool)
        assert frames == [{"done": None}]
        assert server.paths and set(server.paths) == {PATHS[mode]}
