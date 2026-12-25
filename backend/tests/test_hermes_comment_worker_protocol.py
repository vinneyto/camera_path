import json
import os
import runpy
import socket
import subprocess
import sys
import time
from pathlib import Path

import httpx
import pytest

INTEGRATION = Path(__file__).resolve().parents[2] / "integrations/hermes-comment-agent"


def test_packaged_manifest_is_strict_json_with_only_graph_tools():
    profile = json.loads((INTEGRATION / "profile.json").read_text())
    tool, proposal = profile["tools"]
    assert tool["name"] == "read_scene"
    assert tool["parameters"] == {"type": "object", "properties": {}, "additionalProperties": False}
    assert proposal["name"] == "create_proposal"
    assert proposal["parameters"]["required"] == ["operations", "summary"]
    assert set(proposal["parameters"]["properties"]) == {"operations", "summary"}


def test_invalidated_context_cannot_reuse_a_provider_graph_receipt():
    delivery_type = runpy.run_path(str(INTEGRATION / "provider_delivery.py"))["GraphDelivery"]
    endpoint = httpx.URL("http://127.0.0.1:8081/v1/chat/completions")
    delivery = delivery_type(endpoint, "fixture")
    graph = '{"ok":true,"result":{"placements":[{"id":"first"},{"id":"other"}]}}'
    args = {"summary": "Example"}
    received = []

    def reply(request):
        received.append(request)
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "finish_reason": "tool_calls",
                        "message": {
                            "tool_calls": [
                                {
                                    "id": "proposal",
                                    "function": {
                                        "name": "create_proposal",
                                        "arguments": '{"summary":"Example"}',
                                    },
                                }
                            ]
                        },
                    }
                ]
            },
        )

    def send(client, *, content=graph, call="graph", role="tool"):
        return client.post(
            endpoint,
            json={
                "model": "fixture",
                "messages": [
                    {"role": role, "tool_call_id": call, "content": content},
                ],
            },
        )

    with httpx.Client(
        transport=httpx.MockTransport(reply),
        event_hooks={
            "request": [delivery.on_request],
            "response": [delivery.on_response],
        },
    ) as client:
        delivery.set_graph("graph", graph, "backend-only")
        assert delivery.take_receipt("proposal", args) is None  # Same tool batch.
        send(client)
        assert delivery.take_receipt("not-this-call", args) is None
        assert delivery.take_receipt("proposal", args) == "backend-only"
        assert delivery.take_receipt("proposal", args) is None
        for modified in (
            {"content": "<persisted-output>first</persisted-output>"},
            {"call": "other-result"},
            {"role": "user"},
        ):
            send(client)
            valid_request = received[-1]
            with pytest.raises(RuntimeError, match="Complete scene graph absent"):
                send(client, **modified)
            assert received[-1] is valid_request  # Rejected before the HTTP transport.
            assert delivery.take_receipt("proposal", args) is None
        send(client)
        delivery.begin_call()  # A fallback without observed HTTP cannot reuse a receipt.
        assert delivery.take_receipt("proposal", args) is None


@pytest.mark.skipif(sys.platform != "linux", reason="Linux worker guardian")
def test_launcher_never_boots_worker_if_owner_is_already_dead(tmp_path):
    runtime = tmp_path / "runtime"
    runtime.mkdir()
    home = tmp_path / "home"
    read_fd, write_fd = os.pipe()
    os.close(write_fd)
    peer, child = socket.socketpair()
    try:
        with peer, child:
            process = subprocess.run(
                [
                    sys.executable,
                    "-IB",
                    str(INTEGRATION / "launch.py"),
                    str(runtime),
                    str(child.fileno()),
                    str(read_fd),
                    str(time.monotonic_ns() + 10_000_000_000),
                ],
                cwd=tmp_path,
                env={
                    "HERMES_HOME": str(home),
                    "HERMES_INSTALL_STATE_DIR": str(tmp_path / "install"),
                },
                pass_fds=(read_fd, child.fileno()),
                start_new_session=True,
                timeout=3,
                capture_output=True,
            )
        assert process.returncode == 1 and not process.stderr
        assert not home.exists()  # The worker must not reach even the home/bootstrap step.
    finally:
        os.close(read_fd)
