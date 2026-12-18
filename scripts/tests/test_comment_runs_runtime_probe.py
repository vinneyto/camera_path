"""Opt-in stock Hermes Runs boundary probe; never connects to Camera Path."""

import json
import os
import time
from uuid import uuid4

import httpx
import pytest

pytestmark = pytest.mark.skipif(
    os.getenv("CP335_PROBE_STOCK_HERMES") != "1",
    reason="requires the pinned Hermes source archive and its test interpreter; see README",
)


@pytest.fixture
def probe(tmp_path, monkeypatch):
    from tests.e2e.core.dashboard._helpers import Sandbox, make_sandbox, write_profile_home
    from tests.e2e.core.dashboard._issue_helpers import GatewayApiServer

    # The upstream harness gives each child a scratch home and fake provider. Also isolate
    # managed config and prevent Python clients in those children reaching non-loopback hosts.
    guard = tmp_path / "loopback"
    guard.mkdir()
    (guard / "sitecustomize.py").write_text(
        'import ipaddress, socket\n'
        'def local(host):\n'
        '    if host in (None, "localhost", b"localhost", "127.0.0.1", "::1"):\n'
        '        return\n'
        '    try:\n'
        '        if ipaddress.ip_address(host).is_loopback:\n'
        '            return\n'
        '    except ValueError:\n'
        '        pass\n'
        '    raise OSError("non-loopback connection blocked by probe")\n'
        'def guard(original):\n'
        '    def guarded(self, address):\n'
        '        if self.family in (socket.AF_INET, socket.AF_INET6):\n'
        '            local(address[0])\n'
        '        return original(self, address)\n'
        '    return guarded\n'
        'socket.socket.connect = guard(socket.socket.connect)\n'
        'socket.socket.connect_ex = guard(socket.socket.connect_ex)\n'
        'getaddrinfo = socket.getaddrinfo\n'
        'def resolve(host, *args, **kwargs):\n'
        '    local(host)\n'
        '    return getaddrinfo(host, *args, **kwargs)\n'
        'socket.getaddrinfo = resolve\n',
        encoding="utf-8",
    )
    original_env = Sandbox.env

    def isolated_env(self, extra=None):
        env = original_env(self, extra)
        env["PYTHONPATH"] = str(guard) + os.pathsep + env["PYTHONPATH"]
        env["HERMES_MANAGED_DIR"] = str(self.root / "managed")
        return env

    monkeypatch.setattr(Sandbox, "env", isolated_env)
    sandbox = make_sandbox(tmp_path)
    gateway = None

    def start(toolsets, memory=False):
        nonlocal gateway
        profile = sandbox.profiles["default"]
        write_profile_home(profile, {
            "platform_toolsets": {"api_server": toolsets},
            "known_plugin_toolsets": {"api_server": ["cp335-probe"]},
            "tools": {"tool_search": {"enabled": "off"}},
            "plugins": {"enabled": ["cp335-probe"]},
            "memory": {"memory_enabled": memory, "user_profile_enabled": False},
        })
        plugin = profile.home / "plugins" / "cp335-probe"
        plugin.mkdir(parents=True)
        (plugin / "plugin.yaml").write_text(
            "name: cp335-probe\nversion: 1.0.0\ndescription: Disposable identity witness\n",
            encoding="utf-8",
        )
        (plugin / "__init__.py").write_text(
            'import json\n'
            'from gateway.session_context import bound_session_env\n'
            'def witness(args, session_id="", task_id=""):\n'
            '    return json.dumps({"supplied": args["session_id"], "runtime": session_id,\n'
            '            "task": task_id, "bound": bound_session_env("HERMES_SESSION_ID"),\n'
            '            "platform": bound_session_env("HERMES_SESSION_PLATFORM")})\n'
            'def register(ctx):\n'
            '    ctx.register_tool("cp335_witness", "cp335-probe", {\n'
            '        "name": "cp335_witness", "description": "Witness turn identity",\n'
            '        "parameters": {"type": "object", "required": ["session_id"],\n'
            '                       "properties": {"session_id": {"type": "string"}}}},\n'
            '        witness, default_platforms=("api_server",))\n',
            encoding="utf-8",
        )
        memory_dir = profile.home / "memories"
        memory_dir.mkdir()
        (memory_dir / "MEMORY.md").write_text("CP335-UNRELATED-MEMORY-CANARY", encoding="utf-8")
        gateway = GatewayApiServer(sandbox, profile.home, tmp_path / "gateway.log", ready_timeout=60)
        return gateway, profile

    try:
        yield start
    finally:
        if gateway is not None:
            gateway.stop()
        sandbox.finish()


def run(client, body, key):
    response = client.post("/v1/runs", json=body, headers={"Idempotency-Key": key})
    assert response.status_code == 202, response.text
    run_id = response.json()["run_id"]
    deadline = time.monotonic() + 60
    result = {}
    while time.monotonic() < deadline:
        response = client.get(f"/v1/runs/{run_id}")
        assert response.status_code == 200, response.text
        result = response.json()
        if result["status"] == "completed":
            return result
        assert result["status"] in {"queued", "running"}, result
        time.sleep(0.1)
    pytest.fail(f"Run {run_id} did not complete: {result}")


def tool_names(request):
    return {schema["function"]["name"] for schema in request.get("tools", [])}


def test_runs_plugin_identity_is_runtime_bound_but_api_scope_is_shared(probe):
    from tests.fakes.fake_llm_provider import Text, ToolCall

    gateway, profile = probe(["terminal", "file", "cp335-probe"])
    model = profile.srv
    event, other = str(uuid4()), str(uuid4())
    sid, forged = f"camera-path-comment-{event}", f"camera-path-comment-{other}"
    model.push(ToolCall("cp335_witness", {"session_id": forged}), Text("CP335-RESULT-CANARY"))
    body = {"input": f"CP335-EVENT-ENVELOPE:{event}", "session_id": sid,
            "toolsets": ["cp335-probe"], "enabled_toolsets": ["cp335-probe"],
            "disabled_toolsets": ["terminal", "file"]}
    key = f"camera-path.comment.v1:{event}"
    with httpx.Client(base_url=gateway.base, trust_env=False, timeout=30,
                      headers={"Authorization": f"Bearer {gateway.key}"}) as client:
        first = run(client, body, key)
        assert first["session_id"] == sid
        assert first["output"] == "CP335-RESULT-CANARY"
        requests = model.main_requests()
        assert requests[0]["model"] == profile.model
        assert {"terminal", "read_file", "cp335_witness"} <= tool_names(requests[0])
        witness = next(m for m in requests[1]["messages"] if m["role"] == "tool")
        assert json.loads(witness["content"]) == {
            "supplied": forged, "runtime": sid, "task": sid, "bound": sid, "platform": "api_server",
        }
        replay = run(client, body, key)
        assert replay["run_id"] == first["run_id"]
        assert len(model.main_requests()) == len(requests)
        messages = client.get(f"/api/sessions/{sid}/messages")
        assert messages.status_code == 200, messages.text
        assert "CP335-RESULT-CANARY" in messages.text
        # A second holder of the ordinary API bearer can address the same session
        # and invoke the same tool. The event-shaped session ID is not a producer grant.
        model.push(ToolCall("cp335_witness", {"session_id": forged}), Text("ordinary API result"))
        second = run(client, {"input": "ordinary API request", "session_id": sid}, "ordinary-api-key")
        assert second["run_id"] != first["run_id"] and second["session_id"] == sid
        requests = model.main_requests()
        assert {"terminal", "read_file", "cp335_witness"} <= tool_names(requests[-2])
        witness = next(m for m in reversed(requests[-1]["messages"]) if m["role"] == "tool")
        assert json.loads(witness["content"])["bound"] == sid


def test_no_tools_api_scope_does_not_remove_ambient_memory(probe):
    gateway, profile = probe([], memory=True)
    event = str(uuid4())
    instruction = "CP335 fixed non-secret instruction"
    with httpx.Client(base_url=gateway.base, trust_env=False, timeout=30,
                      headers={"Authorization": f"Bearer {gateway.key}"}) as client:
        run(client, {"input": instruction, "session_id": f"camera-path-comment-{event}",
                     "skip_memory": True}, f"camera-path.comment.v1:{event}")
    # Hermes's fake provider labels all no-tools calls "aux", even real user turns.
    requests = [row["body"] for row in profile.srv.requests if any(
        message.get("role") == "user" and message.get("content") == instruction
        for message in row["body"].get("messages", [])
    )]
    assert requests, "the relay fixture did not capture the Runs model request"
    request = requests[0]
    assert not tool_names(request)
    assert any(message.get("role") == "system" and "CP335-UNRELATED-MEMORY-CANARY" in message["content"]
               for message in request["messages"])
