"""Installation provider settings via a disposable, real HTTP backend."""

import base64
import json
import os
import shutil
import socket
import sqlite3
import ssl
import subprocess
import sys
from contextlib import closing, contextmanager
from http.client import HTTPConnection, parse_headers
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Event, Thread
from uuid import uuid4

import pytest
import test_hermes_comment_worker_transports as transports
from conftest import Backend
from test_api_keys import issue
from test_comment_threads import CREATE, note, pin_thread
from test_hermes_comment_agent import WORKER_START_TIMEOUT, intake, wait_for
from test_hermes_comment_worker_transports import INTEGRATION, responses_reply

pinned_runtime = transports.pinned_runtime
PATH = "/api/v1/admin/agent-provider"
DEFAULT = "gpt-6.2-sol"
TERRA = "gpt-6.1-terra"
LUNA = "gpt-6-luna"
SAVED = "sk-cp-disposable-persistence-sentinel"
CANDIDATE = "sk-cp-disposable-candidate-sentinel"
REPLACEMENT = "sk-cp-disposable-replacement-sentinel"
LEGACY = "sk-cp-disposable-legacy-sentinel"


def expected(model=DEFAULT, has_key=False):
    return {
        "provider": "openai",
        "model": model,
        "reasoning_effort": "medium",
        "has_api_key": has_key,
    }


@pytest.fixture
def managed(tmp_path):
    backend = Backend(tmp_path)
    backend.env.update(
        CAMERA_PATH_HERMES_COMMENT_SETTINGS_KEY=base64.urlsafe_b64encode(os.urandom(32)).decode(),
        CAMERA_PATH_HERMES_COMMENT_PROVIDER="custom",
        CAMERA_PATH_HERMES_COMMENT_MODEL="legacy-fixture",
        CAMERA_PATH_HERMES_COMMENT_API_KEY=LEGACY,
    )
    try:
        backend.setup()
        backend.login()
        yield backend
    finally:
        backend.close()


def test_provider_settings_requires_the_installation_editor(managed):
    _, agent = issue(managed, "agent", allow_destructive=True)
    _, worker = issue(managed, "worker")
    for credential in ({}, agent, worker, {"Authorization": "Bearer invalid"}):
        managed.request("GET", PATH, 401, headers=credential, auth=False)
        managed.request("PUT", PATH, 401, headers=credential, auth=False, json={"model": TERRA})
        managed.request("POST", PATH + "/test", 401, headers=credential, auth=False, json={})
        managed.request(
            "PUT",
            PATH,
            401,
            headers={**credential, "Content-Type": "application/json"},
            auth=False,
            content=b"{",
        )
    assert managed.request("GET", PATH).json() == expected()


def test_provider_settings_encrypted_round_trip_and_no_side_effect_from_probe(managed):
    b = managed
    assert b.request("GET", PATH).json() == expected()
    assert b.request("POST", PATH + "/test", json={"model": TERRA}).json() == {
        "status": "missing_key"
    }
    saved = b.request("PUT", PATH, json={"model": TERRA, "api_key": SAVED})
    assert saved.json() == expected(TERRA, True)
    assert "no-store" in saved.headers["cache-control"]
    db_path = b.directory / "db.sqlite3"
    with closing(sqlite3.connect(db_path)) as db:
        first = db.execute("SELECT ciphertext FROM hermes_comment_provider_secret").fetchone()[0]
        assert isinstance(first, bytes) and SAVED.encode() not in first
        assert db.execute("SELECT model FROM hermes_comment_provider_settings").fetchall() == [
            (TERRA,)
        ]
    b.stop()
    b.start()
    assert b.request("GET", PATH).json() == expected(TERRA, True)
    assert b.request("PUT", PATH, json={"model": LUNA}).json() == expected(LUNA, True)
    for body in ({"model": TERRA}, {"model": DEFAULT, "api_key": CANDIDATE}):
        assert b.request("POST", PATH + "/test", json=body).json() == {
            "status": "runtime_unavailable"
        }
        assert b.request("GET", PATH).json() == expected(LUNA, True)
        with closing(sqlite3.connect(db_path)) as db:
            assert db.execute(
                "SELECT ciphertext FROM hermes_comment_provider_secret"
            ).fetchall() == [(first,)]
    assert b.request("PUT", PATH, json={"model": DEFAULT, "api_key": REPLACEMENT}).json() == (
        expected(DEFAULT, True)
    )
    with closing(sqlite3.connect(db_path)) as db:
        assert (
            db.execute("SELECT ciphertext FROM hermes_comment_provider_secret").fetchone()[0]
            != first
        )
    assert b.request("PUT", PATH, json={"model": DEFAULT, "api_key": None}).json() == expected()
    assert b.request("POST", PATH + "/test", json={"model": DEFAULT}).json() == {
        "status": "missing_key"
    }
    with closing(sqlite3.connect(db_path)) as db:
        assert db.execute("SELECT ciphertext FROM hermes_comment_provider_secret").fetchall() == []
        assert db.execute("SELECT id, model FROM hermes_comment_provider_settings").fetchall() == [
            (1, DEFAULT)
        ]
    b.stop()
    assert b.llm.requests == []
    for file in b.directory.glob("db.sqlite3*"):
        contents = file.read_bytes()
        assert all(
            value.encode() not in contents for value in (SAVED, CANDIDATE, REPLACEMENT, LEGACY)
        )


def test_provider_validation_never_echoes_request_data(managed):
    b = managed
    for method, route, body in (
        ("PUT", PATH, {"model": CANDIDATE, "api_key": CANDIDATE}),
        ("PUT", PATH, {"model": TERRA, "api_key": "\n" + CANDIDATE}),
        ("PUT", PATH, {"model": TERRA, "api_key": 123}),
        ("PUT", PATH, {"model": TERRA, "api_key": ""}),
        ("PUT", PATH, {"model": TERRA, "api_key": {CANDIDATE: CANDIDATE}}),
        ("PUT", PATH, {"model": TERRA, CANDIDATE: CANDIDATE}),
        ("PUT", PATH, {"model": TERRA, "reasoning_effort": "high"}),
        ("POST", PATH + "/test", {"model": TERRA, "api_key": None}),
        ("POST", PATH + "/test", {"model": TERRA, "base_url": CANDIDATE}),
    ):
        response = b.request(method, route, 422, json=body)
        assert response.json()["code"] == "validation_error"
        assert CANDIDATE not in response.text
    malformed = b.request(
        "PUT",
        PATH,
        422,
        headers={"Content-Type": "application/json"},
        content=f'{{"api_key":"{CANDIDATE}", INVALID'.encode(),
    )
    assert CANDIDATE not in malformed.text
    b.request("PUT", PATH, 413, json={"model": TERRA, "api_key": CANDIDATE * 4096})
    assert b.request("GET", PATH).json() == expected()
    assert CANDIDATE not in (b.directory / "backend.log").read_text()


def test_provider_settings_missing_master_is_sanitized(editor):
    response = editor.request("GET", PATH, 503)
    assert response.json()["code"] == "agent_unavailable"
    assert editor.request("PUT", PATH, 503, json={"model": TERRA, "api_key": SAVED})
    assert editor.request("POST", PATH + "/test", json={"model": TERRA}).json() == {
        "status": "runtime_unavailable"
    }


@pytest.fixture(scope="module")
def probe_python():
    if sys.platform != "linux":
        pytest.skip("Linux worker guardian")
    if hasattr(os, "pidfd_open"):
        return sys.executable
    # Some uv-managed interpreters omit pidfd_open; the synthetic worker needs only stdlib.
    python = shutil.which("python3", path=os.defpath)
    if (
        not python
        or subprocess.run(
            [python, "-IB", "-c", "from os import pidfd_open"],
            env={},
            capture_output=True,
            timeout=3,
        ).returncode
    ):
        pytest.skip("Linux worker guardian requires os.pidfd_open")
    return str(Path(python).resolve())


def configure_synthetic_probe(backend, python, provider_port, stage):
    # Keep real runtime attestation and the guardian; replace only the launcher workload.
    runtime = backend.directory / "synthetic-runtime"
    integration = backend.directory / "synthetic-integration"
    integration.mkdir()
    origin = "https://example.invalid/synthetic-runtime"

    def git(*args):
        return subprocess.check_output(
            ["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", *args],
            cwd=backend.directory,
            env={**backend.env, "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull},
            text=True,
            timeout=5,
        ).strip()

    git("init", "--quiet", "--template=", str(runtime))
    git("-C", str(runtime), "commit", "--quiet", "--allow-empty", "-m", "Synthetic runtime")
    git("-C", str(runtime), "remote", "add", "origin", origin)
    revision = git("-C", str(runtime), "rev-parse", "HEAD")
    (integration / "runtime.lock").write_text(f"{origin}\n{revision}\n")
    started = backend.directory / "worker-started.json"
    (integration / "launch.py").write_text(f"""
import http.client, json, os, runpy, signal, socket, sys
from pathlib import Path

supervise = runpy.run_path({str(INTEGRATION / "worker_lifetime.py")!r})['supervise']
fd, lifetime, deadline = map(int, sys.argv[2:5])
assert sys.argv[5:] == ['--probe-provider']

def run():
    with socket.socket(fileno=fd) as peer, peer.makefile('rwb') as ipc:
        snapshot = json.loads(ipc.readline())
        started = Path({str(started)!r})
        marker = started.with_suffix('.tmp')
        marker.write_text(json.dumps([os.getppid(), os.getpid(), str(Path.cwd())]))
        marker.replace(started)
        if {stage == "startup"!r}:
            signal.pause()  # Hold startup before emitting readiness or dialing the provider.
        ipc.write(b'{{"ready":true}}\\n')
        ipc.flush()
        connection = http.client.HTTPConnection('127.0.0.1', {provider_port})
        connection.request('POST', '/probe', body=snapshot['model'])
        assert connection.getresponse().status == 200
        ipc.write(b'{{"connected":true}}\\n')
        ipc.flush()

raise SystemExit(supervise(lifetime, fd, deadline, run))
""")
    backend.stop()
    backend.env.update(
        CAMERA_PATH_HERMES_COMMENT_RUNTIME_DIR=str(runtime),
        CAMERA_PATH_HERMES_COMMENT_PYTHON=python,
        CAMERA_PATH_HERMES_COMMENT_INTEGRATION_DIR=str(integration),
    )
    backend.start()
    return started


@pytest.mark.parametrize("stage", ["startup", "provider", "connected"])
def test_provider_connection_probe_lifetime(probe_python, managed, stage):
    with socket.create_server(("127.0.0.1", 0)) as provider:
        provider.settimeout(8)
        started = configure_synthetic_probe(managed, probe_python, provider.getsockname()[1], stage)
        body = json.dumps({"model": TERRA, "api_key": CANDIDATE})
        with closing(HTTPConnection("127.0.0.1", managed.port, timeout=8)) as client:
            client.request(
                "POST",
                PATH + "/test",
                body=body,
                headers={
                    "Authorization": f"Bearer {managed.token}",
                    "Content-Type": "application/json",
                },
            )
            wait_for(bool, started.is_file, timeout=15)
            guardian_pid, worker_pid, job = json.loads(started.read_text())
            resources = (Path(f"/proc/{guardian_pid}"), Path(f"/proc/{worker_pid}"), Path(job))
            assert all(p.exists() for p in resources)

            if stage == "startup":
                client.close()
            else:
                peer, _ = provider.accept()
                with peer, peer.makefile("rb") as request:
                    peer.settimeout(8)
                    assert request.readline() == b"POST /probe HTTP/1.1\r\n"
                    assert request.read(int(parse_headers(request)["Content-Length"])) == (
                        TERRA.encode()
                    )
                    if stage == "connected":
                        peer.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")
                        response = client.getresponse()
                        assert response.status == 200
                        assert response.headers["Cache-Control"] == "private, no-store"
                        assert json.loads(response.read()) == {"status": "connected"}
                    else:
                        client.close()
                        # The provider must not need to release its held response.
                        assert request.read(1) == b""

            wait_for(bool, lambda: not any(p.exists() for p in resources), timeout=5)
        assert managed.request("GET", PATH).json() == expected()


FIRST_TURN = "First turn held by the local fixture."
AFTER_UPDATE = "Second turn after key rotation."
AFTER_MODEL_CHANGE = "Third turn after a model-only change."
PROBE_TEXT = "Reply with OK. This is a connection test."
RAW_PROBE_REPLY = "Provider-only reply, deliberately not the word OK."


class OpenAIResponsesFixture(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        server = self.server
        try:
            data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            # The fixture only overrides the physical dial, not the Host, URL, provider or wire API.
            assert self.path == "/v1/responses"
            assert self.headers["Host"] == "api.openai.com"
            assert data["reasoning"]["effort"] == "medium"
            assert data["store"] is False
            bearer = self.headers["Authorization"]
            content = data["input"][-1]["content"]
            user_text = content if isinstance(content, str) else content[-1]["text"]
            model = data["model"]
            server.seen.append((model, bearer, user_text))
            if user_text == PROBE_TEXT:
                assert "tools" not in data and "tool_choice" not in data
                assert data["max_output_tokens"] == 512
                assert (
                    len([message for message in data["input"] if message.get("role") == "user"])
                    == 1
                )
                assert FIRST_TURN not in json.dumps(data)
                if bearer == f"Bearer {CANDIDATE}":
                    # Mimic a provider error that contains the full rejected secret.
                    body = json.dumps(
                        {"error": {"message": CANDIDATE, "code": "invalid_api_key"}}
                    ).encode()
                    self.respond(401, body, "application/json")
                    return
                reply = RAW_PROBE_REPLY
            else:
                assert {tool["name"] for tool in data["tools"]} == {
                    "query_scene_objects",
                    "create_proposal",
                }
                if user_text == FIRST_TURN:
                    server.entered.set()
                    assert server.release.wait(30), "Test never released held provider response"
                reply = "Synthetic answer."
            self.respond(
                200, responses_reply(len(server.seen), text=reply, model=model), "text/event-stream"
            )
        except Exception as error:
            server.errors.append(repr(error))
            self.send_error(400)

    def respond(self, status, body, content_type):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


@contextmanager
def isolated_openai(directory):
    cert, key = directory / "test-cert.pem", directory / "test-key.pem"
    subprocess.run(
        [
            "openssl",
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "1",
            "-subj",
            "/CN=api.openai.com",
            "-addext",
            "subjectAltName=DNS:api.openai.com",
            "-out",
            str(cert),
            "-keyout",
            str(key),
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=True,
        timeout=15,
    )
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(cert, key)
    with ThreadingHTTPServer(("127.0.0.1", 0), OpenAIResponsesFixture) as server:
        server.socket = tls.wrap_socket(server.socket, server_side=True)
        server.errors, server.seen = [], []
        server.entered, server.release = Event(), Event()
        # Test-only integration copy: preserve the real launcher, guardian and Landlock.
        # Route only the fixed OpenAI hostname to the synthetic TLS listener and forbid
        # all other DNS/egress. The TLS certificate is still checked for the real hostname.
        integration = directory / "loopback-integration"
        shutil.copytree(INTEGRATION, integration, ignore=shutil.ignore_patterns("__pycache__"))
        containment = integration / "containment.py"
        with containment.open("a") as source:
            source.write(f"""
_real_contain = contain

def contain(runtime, folder, integration, provider_port):
    import socket
    assert provider_port == 443
    certificate = folder / "test-cert.pem"
    certificate.write_text({cert.read_text()!r})
    os.environ["SSL_CERT_FILE"] = str(certificate)
    getaddrinfo = socket.getaddrinfo

    def local_only(host, port, *args, **kwargs):
        assert host == "api.openai.com" and port == 443, (host, port)
        return getaddrinfo("127.0.0.1", {server.server_port}, *args, **kwargs)

    socket.getaddrinfo = local_only
    return _real_contain(runtime, folder, integration, {server.server_port})
""")
        serving = Thread(target=server.serve_forever, daemon=True)
        serving.start()
        try:
            yield integration, server
        finally:
            server.release.set()
            server.shutdown()
            serving.join(timeout=5)


def test_managed_openai_real_hermes_probe_and_turn_snapshots(managed, pinned_runtime):
    b = managed
    with isolated_openai(b.directory) as (integration, provider):
        runtime, python = pinned_runtime
        b.stop()
        b.env.update(
            CAMERA_PATH_HERMES_COMMENT_RUNTIME_DIR=str(runtime),
            CAMERA_PATH_HERMES_COMMENT_PYTHON=str(python),
            CAMERA_PATH_HERMES_COMMENT_INTEGRATION_DIR=str(integration),
            CAMERA_PATH_HERMES_COMMENT_BASE_URL=f"http://127.0.0.1:{b.llm.server_port}/v1",
            CAMERA_PATH_HERMES_COMMENT_API_MODE="codex_responses",
        )
        b.start()
        project = b.project("Managed provider")
        old = project.mutate(
            "POST", CREATE, 201, json=note("Never replay me", position=[0, 0, 0])
        ).json()
        assert intake(b) == ([], [])
        assert b.request("PUT", PATH, json={"model": DEFAULT, "api_key": SAVED}).json() == (
            expected(DEFAULT, True)
        )
        for body, result in (
            ({"model": TERRA, "api_key": CANDIDATE}, "connection_failed"),
            ({"model": LUNA, "api_key": REPLACEMENT}, "connected"),
            ({"model": TERRA}, "connected"),
        ):
            # The normal HTTP fixture timeout is shorter than the bounded connection probe.
            tested = b.request("POST", PATH + "/test", json=body, timeout=40)
            assert tested.json() == {"status": result}, (provider.errors, provider.seen)
            assert RAW_PROBE_REPLY not in tested.text
            assert b.request("GET", PATH).json() == expected(DEFAULT, True)
        assert provider.seen == [
            (TERRA, f"Bearer {CANDIDATE}", PROBE_TEXT),
            (LUNA, f"Bearer {REPLACEMENT}", PROBE_TEXT),
            (TERRA, f"Bearer {SAVED}", PROBE_TEXT),
        ]
        b.stop()
        b.env["CAMERA_PATH_HERMES_COMMENT_ENABLED"] = "true"
        b.start()
        first = project.mutate(
            "POST", CREATE, 201, json=note(FIRST_TURN, position=[0, 0, 0])
        ).json()
        thread = pin_thread(first["pin"]["id"])
        assert provider.entered.wait(WORKER_START_TIMEOUT), provider.errors
        assert b.request("PUT", PATH, json={"model": LUNA, "api_key": REPLACEMENT}).json() == (
            expected(LUNA, True)
        )
        project.mutate(
            "POST", thread, 201, json={"text": AFTER_UPDATE, "client_message_id": str(uuid4())}
        )
        provider.release.set()
        messages = wait_for(
            lambda value: len(value) == 4, lambda: project.get(thread).json()["messages"]
        )
        assert [m["text"] for m in messages if m.get("author_kind") != "local_agent"] == [
            FIRST_TURN,
            AFTER_UPDATE,
        ]
        assert [m["text"] for m in messages if m.get("author_kind") == "local_agent"] == [
            "Synthetic answer.",
            "Synthetic answer.",
        ]
        assert b.request("PUT", PATH, json={"model": TERRA}).json() == expected(TERRA, True)
        project.mutate("POST", thread, 201, json=note(AFTER_MODEL_CHANGE))
        messages = wait_for(
            lambda value: len(value) == 6, lambda: project.get(thread).json()["messages"]
        )
        assert [m["text"] for m in messages[-2:]] == [AFTER_MODEL_CHANGE, "Synthetic answer."]
        assert provider.seen[3:] == [
            (DEFAULT, f"Bearer {SAVED}", FIRST_TURN),
            (LUNA, f"Bearer {REPLACEMENT}", AFTER_UPDATE),
            (TERRA, f"Bearer {REPLACEMENT}", AFTER_MODEL_CHANGE),
        ]
        assert b.request("PUT", PATH, json={"model": LUNA, "api_key": None}).json() == expected(
            LUNA
        )
        for restart, text in (
            (False, "Removed key cannot fall back"),
            (True, "Missing master cannot fall back"),
        ):
            if restart:
                b.stop()
                b.env.pop("CAMERA_PATH_HERMES_COMMENT_SETTINGS_KEY")
                b.start()
            item = project.mutate("POST", CREATE, 201, json=note(text, position=[0, 0, 0])).json()
            wait_for(lambda value: value == ([], []), lambda: intake(b))
            assert project.get(pin_thread(item["pin"]["id"])).json()["messages"] == [
                item["message"]
            ]
        assert not provider.errors and len(provider.seen) == 6
        assert b.llm.requests == []
        assert project.get(pin_thread(old["pin"]["id"])).json()["messages"] == [old["message"]]
        log = (b.directory / "backend.log").read_text()
        assert all(
            value not in log for value in (SAVED, CANDIDATE, REPLACEMENT, RAW_PROBE_REPLY, LEGACY)
        )
