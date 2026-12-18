"""Opt-in stock Hermes Runs checks with disposable loopback services."""

import importlib.util
import json
import os
import sqlite3
import time
from contextlib import closing
from pathlib import Path
from threading import Event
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
        "import ipaddress, socket\n"
        "def local(host):\n"
        '    if host in (None, "localhost", b"localhost", "127.0.0.1", "::1"):\n'
        "        return\n"
        "    try:\n"
        "        if ipaddress.ip_address(host).is_loopback:\n"
        "            return\n"
        "    except ValueError:\n"
        "        pass\n"
        '    raise OSError("non-loopback connection blocked by probe")\n'
        "def guard(original):\n"
        "    def guarded(self, address):\n"
        "        if self.family in (socket.AF_INET, socket.AF_INET6):\n"
        "            local(address[0])\n"
        "        return original(self, address)\n"
        "    return guarded\n"
        "socket.socket.connect = guard(socket.socket.connect)\n"
        "socket.socket.connect_ex = guard(socket.socket.connect_ex)\n"
        "getaddrinfo = socket.getaddrinfo\n"
        "def resolve(host, *args, **kwargs):\n"
        "    local(host)\n"
        "    return getaddrinfo(host, *args, **kwargs)\n"
        "socket.getaddrinfo = resolve\n",
        encoding="utf-8",
    )
    original_env = Sandbox.env

    def isolated_env(self, extra=None):
        env = original_env(self, extra)
        env["PYTHONPATH"] = str(guard) + os.pathsep + env["PYTHONPATH"]
        env["HERMES_MANAGED_DIR"] = str(self.root / "managed")
        return env

    monkeypatch.setattr(Sandbox, "env", isolated_env)
    sandbox = None
    gateway = None

    def start(respond):
        nonlocal sandbox, gateway
        sandbox = make_sandbox(tmp_path, responder=lambda _profile: respond)
        profile = sandbox.profiles["default"]
        # FakeLLMServer labels a turn without tools as auxiliary. Script both routes.
        assert profile.srv is not None
        profile.srv.set_aux_responder(respond)
        write_profile_home(profile, {"auxiliary": {"title_generation": {"enabled": False}}})
        gateway = GatewayApiServer(
            sandbox, profile.home, tmp_path / "gateway.log", ready_timeout=60
        )
        return gateway, profile, guard

    try:
        yield start
    finally:
        if gateway is not None:
            gateway.stop()
        if sandbox is not None:
            sandbox.finish()


def wait_for(predicate, description):
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        if result := predicate():
            return result
        time.sleep(0.1)
    pytest.fail(description)


def user_input(request):
    for message in reversed(request["body"].get("messages", [])):
        text = message.get("content")
        if (
            message.get("role") == "user"
            and isinstance(text, str)
            and text.startswith("Camera Path comment\n")
        ):
            return text
    return None


def test_committed_camera_path_comments_round_trip_via_stock_runs(probe, tmp_path, monkeypatch):
    from tests.fakes.fake_llm_provider import Text

    root = Path(__file__).resolve().parents[2]
    assert (root / "backend/.venv/bin/python").exists(), "sync the Camera Path backend environment"
    harness_path = root / "integration/tests"
    monkeypatch.syspath_prepend(str(harness_path))
    spec = importlib.util.spec_from_file_location(
        "cp337_http_fixture", harness_path / "conftest.py"
    )
    assert spec is not None and spec.loader is not None
    harness = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(harness)

    first_text = "ALPHA-ASK: What should the label say?"
    second_text = "BETA-ASK: Suggest one label."
    follow_text = "ALPHA-FOLLOW-UP: Use the short label."
    first_answer = "Which label would you prefer?"
    second_answer = "Use Panorama."
    follow_answer = "Use Vista."
    first_entered, release_first = Event(), Event()

    def respond(request):
        content = user_input(request)
        if content is None:
            return Text("Auxiliary fixture response")
        if content.endswith(json.dumps(first_text)):
            first_entered.set()
            assert release_first.wait(120), "test did not release first model request"
            return Text(first_answer)
        if content.endswith(json.dumps(second_text)):
            return Text(second_answer)
        assert content.endswith(json.dumps(follow_text)), content
        return Text(follow_answer)

    gateway, profile, guard = probe(respond)
    assert profile.srv is not None
    directory = tmp_path / "camera-path"
    directory.mkdir()
    backend = harness.Backend(directory)

    def submit(project, text, suffix="/comment-pins/thread", **extra):
        return project.mutate(
            "POST", suffix, 201, json={"text": text, "client_message_id": str(uuid4()), **extra}
        ).json()

    def suffix(saved):
        return f"/comment-pins/{saved['pin']['id']}/thread"

    def read_reply(project, saved, previous, answer):
        def read():
            thread = project.get(suffix(saved)).json()
            return thread if len(thread["messages"]) >= len(previous) + 1 else None

        thread = wait_for(read, f"No persisted Camera Path reply for {saved['message']['id']}")
        assert thread["pin"]["status"] == "in_progress"
        assert thread["messages"][:-1] == previous
        reply = thread["messages"][-1]
        assert reply["author_kind"] == "local_agent" and reply["text"] == answer
        assert reply["is_solution"] is False
        return reply

    def receipt(saved):
        with closing(sqlite3.connect(directory / "db.sqlite3")) as conn:
            conn.row_factory = sqlite3.Row
            return conn.execute(
                "SELECT event_id, hermes_run_id, hermes_input, hermes_observation, attempts "
                "FROM comment_event_outbox WHERE message_id = ?",
                (saved["message"]["id"],),
            ).fetchone()

    try:
        backend.env["PYTHONPATH"] = str(guard)
        backend.env["CAMERA_PATH_COMMENT_EVENTS"] = json.dumps(
            {
                "editor_username": backend.email,
                "hermes_origin": gateway.base,
                "hermes_api_key": gateway.key,
            }
        )
        backend.setup()
        backend.login()
        alpha_name, beta_name = "Disposable Alpha", "Disposable Beta"
        alpha, beta = backend.project(alpha_name), backend.project(beta_name)
        sibling_text = "SIBLING-CANARY: Must not leave this pin."
        alpha.mutate(
            "POST", "/comment-pins", 201, json={"position": [0, 0, 0], "text": sibling_text},
        )
        first = submit(alpha, first_text, position=[0, 0, 0])
        assert first_entered.wait(60), gateway.log_tail()
        wait_for(
            lambda: alpha.get(suffix(first)).json()["pin"]["status"] == "in_progress",
            "Camera Path did not observe the stock running state",
        )
        assert receipt(first)["hermes_observation"] == "running"
        assert alpha.get(suffix(first)).json()["messages"] == [first["message"]]
        # Restart the Camera Path worker while the stock run is still in-flight.
        backend.stop()
        backend.start()
        second = submit(beta, second_text, position=[1, 0, 0])
        read_reply(beta, second, [second["message"]], second_answer)
        release_first.set()
        first_reply = read_reply(alpha, first, [first["message"]], first_answer)
        follow = submit(alpha, follow_text, suffix(first))
        read_reply(alpha, follow, [first["message"], first_reply, follow["message"]], follow_answer)

        requests = [text for row in profile.srv.requests if (text := user_input(row)) is not None]
        assert len(requests) == 3
        for index, (project, name, saved) in enumerate([
            (alpha, alpha_name, first), (beta, beta_name, second), (alpha, alpha_name, follow),
        ]):
            content = requests[index]
            assert content == receipt(saved)["hermes_input"]
            assert f"Project: {json.dumps(name)}\n" in content
            assert f"Project ID: {project.id}\n" in content
            assert f"Thread/pin ID: {saved['pin']['id']}\n" in content
            assert f"Trigger message ID: {saved['message']['id']}\n" in content
            assert content.endswith(json.dumps(saved["message"]["text"]))
            other, other_name = (beta, beta_name) if project == alpha else (alpha, alpha_name)
            assert all(value not in content for value in (
                other.id, other_name, sibling_text, gateway.key,
            ))
        assert second_text not in requests[0] and second_text not in requests[2]
        assert first_text not in requests[1] and first_answer not in requests[1]
        assert follow_text not in requests[0] and first_answer not in requests[0]
        assert requests[2].index(first_text) < requests[2].index(first_answer)
        assert requests[2].index(first_answer) < requests[2].index(follow_text)

        original = receipt(first)
        edited_text = "ALPHA-EDIT: This edit must not change the already reserved chat input."
        alpha.mutate(
            "PATCH", f"/comment-pins/{first['pin']['id']}", 200, json={"text": edited_text},
        )
        # Lose only the local admission record after a real stock run; retain Hermes's ledger.
        backend.stop()
        with closing(sqlite3.connect(directory / "db.sqlite3")) as conn, conn:
            conn.execute(
                "UPDATE comment_event_outbox SET delivered_at_ms = NULL, hermes_run_id = NULL, "
                "hermes_observation = NULL, next_attempt_ms = 0 WHERE event_id = ?",
                (original["event_id"],),
            )
        backend.start()

        def replayed():
            row = receipt(first)
            return row if row["hermes_observation"] == "settled" else None

        replay = wait_for(replayed, "Camera Path did not recover the stock result after restart")
        assert replay["hermes_run_id"] == original["hermes_run_id"]
        assert replay["hermes_input"] == original["hermes_input"]
        assert replay["attempts"] == original["attempts"] + 1
        with httpx.Client(base_url=gateway.base, trust_env=False, timeout=10) as hermes:
            result = hermes.get(
                f"/v1/runs/{replay['hermes_run_id']}",
                headers={"Authorization": f"Bearer {gateway.key}"},
            )
        assert result.status_code == 200 and result.json()["output"] == first_answer
        assert result.json()["run_id"] == result.json()["session_id"] == original["hermes_run_id"]
        assert [text for row in profile.srv.requests if (text := user_input(row))] == requests
        alpha_thread = alpha.get(suffix(first)).json()
        assert len(alpha_thread["messages"]) == 4
        assert [m["text"] for m in alpha_thread["messages"]] == [
            edited_text, first_answer, follow_text, follow_answer,
        ]
        assert len(beta.get(suffix(second)).json()["messages"]) == 2
        with closing(sqlite3.connect(directory / "db.sqlite3")) as conn:
            outbox_message_ids = {
                row[0] for row in conn.execute("SELECT message_id FROM comment_event_outbox")
            }
        assert outbox_message_ids == {item["message"]["id"] for item in (first, second, follow)}
        print("stock probe: running before reply; 2 projects, 3 exact inputs, 3 attributed replies")
        print("stock probe: same run ID and input after edit/restart; no extra inference or reply")
    finally:
        release_first.set()
        backend.close()
