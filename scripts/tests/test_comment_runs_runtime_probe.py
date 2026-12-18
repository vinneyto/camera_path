"""Opt-in stock Hermes Runs check for already-attempted v3 compatibility."""

import hmac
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


def test_cutover_settles_already_attempted_stock_runs_without_sending_new_comments(
    probe,
    tmp_path,
    monkeypatch,
):
    from tests.fakes.fake_llm_provider import Text

    root = Path(__file__).resolve().parents[2]
    assert (root / "backend/.venv/bin/python").exists(), "sync the backend environment"
    harness_path = root / "integration/tests"
    monkeypatch.syspath_prepend(str(harness_path))
    spec = importlib.util.spec_from_file_location(
        "cp348_v3_http_fixture", harness_path / "conftest.py"
    )
    assert spec is not None and spec.loader is not None
    harness = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(harness)

    frozen = 'Camera Path comment\nPreviously attempted frozen v3 fixture: "Use the short label."'
    answer = "Use Vista."
    entered, release = Event(), Event()

    def respond(request):
        content = [
            m.get("content") for m in request["body"].get("messages", []) if m.get("role") == "user"
        ]
        if frozen not in content:
            return Text("Auxiliary fixture response")
        entered.set()
        assert release.wait(90), "The test did not release its synthetic provider"
        return Text(answer)

    gateway, profile, guard = probe(respond)
    assert profile.srv is not None
    directory = tmp_path / "cp"
    directory.mkdir()
    backend = harness.Backend(directory)
    database = directory / "db.sqlite3"
    event_id = str(uuid4())
    owner_tag = hmac.digest(
        gateway.key.encode("ascii"), f"camera-path.runs\0{gateway.base}".encode("ascii"), "sha256"
    ).hex()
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
        project = backend.project("Legacy v3 fixture")
        backend.stop()
        backend.env["CAMERA_PATH_HERMES_CHAT_ENABLED"] = "true"
        backend.env["CAMERA_PATH_HERMES_PROFILES"] = json.dumps(
            {project.id: {"url": gateway.base + "/v1", "api_key": gateway.key}}
        )
        backend.start()
        saved = project.mutate(
            "POST",
            "/comment-pins/thread",
            201,
            json={
                "client_message_id": str(uuid4()),
                "text": "Saved owner comment",
                "position": [0, 0, 0],
            },
        ).json()
        pin = saved["pin"]["id"]
        path = f"/comment-pins/{pin}/thread"
        with closing(sqlite3.connect(database)) as conn:
            assert not conn.execute("SELECT 1 FROM comment_event_outbox").fetchall()
        # Simulate the outgoing release admitting a real Runs request before cutover, with its
        # local response lost. The new worker sees only this pre-attempted, byte-frozen row.
        with httpx.Client(base_url=gateway.base, trust_env=False, timeout=15) as stock:
            admitted = stock.post(
                "/v1/runs",
                json={"input": frozen},
                headers={
                    "Authorization": f"Bearer {gateway.key}",
                    "Idempotency-Key": "camera-path.comment.v3:" + event_id,
                },
            )
            assert admitted.status_code == 202
            run_id = admitted.json()["run_id"]
        assert entered.wait(45), gateway.log_tail()
        with closing(sqlite3.connect(database)) as conn, conn:
            conn.execute(
                "INSERT INTO comment_event_outbox (event_id,project_id,pin_id,message_id,version,"
                "project_revision,has_annotation,created_at_ms,attempts,next_attempt_ms,delivered_at_ms,"
                "publisher_username,hermes_destination,hermes_run_id,hermes_input,"
                "hermes_observation) VALUES (?,?,?,?,3,1,0,?,1,0,NULL,?,?,NULL,?,NULL)",
                (
                    event_id,
                    project.id,
                    pin,
                    saved["message"]["id"],
                    time.time_ns() // 1_000_000,
                    backend.email,
                    owner_tag,
                    frozen,
                ),
            )
        wait_for(
            lambda: project.get(path).json()["pin"]["status"] == "in_progress",
            "The compatibility worker did not observe the original stock run",
        )
        release.set()
        thread = wait_for(
            lambda: t if len((t := project.get(path).json())["messages"]) == 2 else None,
            "The original stock run did not settle into its original thread",
        )
        assert thread["messages"][0] == saved["message"]
        assert [(r["id"], r["text"], r.get("author_kind")) for r in thread["messages"][1:]] == [
            (event_id, answer, "local_agent"),
        ]
        with closing(sqlite3.connect(database)) as conn:
            assert conn.execute(
                "SELECT hermes_run_id,hermes_input,attempts,hermes_observation "
                "FROM comment_event_outbox"
            ).fetchall() == [(run_id, frozen, 2, "settled")]
        inferred = [
            r
            for r in profile.srv.requests
            if frozen
            in [m.get("content") for m in r["body"].get("messages", []) if m.get("role") == "user"]
        ]
        assert len(inferred) == 1
    finally:
        release.set()
        backend.close()
