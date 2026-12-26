"""Opt-in real Next/FastAPI regression; build frontend/ before running."""

import json
import os
import socket
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from http.cookiejar import CookieJar, DefaultCookiePolicy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Event, Thread

import httpx
import pytest
import test_hermes_comment_agent
from conftest import ROOT
from test_comment_threads import pin_thread

published_proposal = test_hermes_comment_agent.published_proposal
SESSION = "/api/v1/auth/session"
COOKIE = "camera-path-session"
HEADER = "X-Camera-Path-Comment-Session"


@contextmanager
def running_next(backend_url, directory):
    frontend = ROOT / "frontend"
    assert (frontend / ".next/BUILD_ID").is_file(), "Run npm run build in frontend/ first"
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    env = {k: os.environ[k] for k in ("PATH", "HOME", "LANG", "TMPDIR") if k in os.environ}
    env.update(NEXT_TELEMETRY_DISABLED="1", CAMERA_PATH_BACKEND_URL=backend_url)
    with (directory / "next-proposal-proxy.log").open("w") as log:
        server = subprocess.Popen(
            [
                "node",
                "node_modules/next/dist/bin/next",
                "start",
                "-H",
                "127.0.0.1",
                "-p",
                str(port),
            ],
            cwd=frontend,
            env=env,
            stdout=log,
            stderr=subprocess.STDOUT,
        )
        try:
            deadline = time.monotonic() + 45
            while server.poll() is None and time.monotonic() < deadline:
                try:
                    with socket.create_connection(("127.0.0.1", port), timeout=1):
                        break
                except OSError:
                    time.sleep(0.1)
            else:
                pytest.fail(f"Production Next did not start: {log.name}")
            yield f"http://127.0.0.1:{port}"
        finally:
            server.terminate()
            try:
                server.wait(timeout=10)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait()


@contextmanager
def held_upstream(editor, paths, old_token):
    captured = {path: Event() for path in paths}
    release = Event()
    upstream_status = {}

    class Relay(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            if self.path not in (*paths, SESSION):
                self.send_error(404)
                return
            authorization = self.headers.get("Authorization")
            old_request = self.path in captured and authorization == f"Bearer {old_token}"
            if old_request:
                captured[self.path].set()
                if not release.wait(25):
                    self.send_error(504)
                    return
            # The disposable backend, not this relay, decides whether the bearer is valid.
            with httpx.Client(base_url=editor.url, trust_env=False, timeout=10) as upstream:
                result = upstream.get(
                    self.path, headers={"Authorization": authorization} if authorization else {}
                )
            if old_request:
                upstream_status[self.path] = result.status_code
            self.send_response(result.status_code)
            for name in ("Content-Type", "WWW-Authenticate"):
                if value := result.headers.get(name):
                    self.send_header(name, value)
            self.send_header("Content-Length", str(len(result.content)))
            self.end_headers()
            self.wfile.write(result.content)

    with ThreadingHTTPServer(("127.0.0.1", 0), Relay) as relay:
        thread = Thread(target=relay.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{relay.server_port}", captured, release, upstream_status
        finally:
            release.set()
            relay.shutdown()
            thread.join(timeout=5)


@pytest.mark.skipif(
    os.environ.get("CP_TEST_PROPOSAL_PROXY") != "1",
    reason="requires a production Next build",
)
def test_late_proposal_read_401s_do_not_clear_replacement_cookie(editor, published_proposal):
    project, first, *_ = published_proposal
    base = pin_thread(first["pin"]["id"]) + "/scene-proposals"
    (version,) = project.get(base).json()["versions"]
    paths = (project.path + base, f"{project.path}{base}/{version['version_id']}")
    token_a = editor.token
    session_a = editor.request("GET", SESSION).json()
    canonical = project.get("/scene-objects")
    token_b = editor.login()
    session_b = editor.request("GET", SESSION).json()
    assert session_a["session_id"] != session_b["session_id"]
    assert session_a["user_id"] == session_b["user_id"]

    # Only for this loopback HTTP client: process production Secure-cookie
    # headers, as a browser does on loopback. Next's actual policy is unchanged.
    jar = CookieJar(policy=DefaultCookiePolicy(secure_protocols=("http", "https")))
    with (
        held_upstream(editor, paths, token_a) as (upstream, captured, release, statuses),
        running_next(upstream, editor.directory) as origin,
        httpx.Client(base_url=origin, trust_env=False, cookies=jar, timeout=35) as browser,
        ThreadPoolExecutor(max_workers=2) as pool,
    ):

        def install(token):
            browser.cookies.set(COOKIE, token, domain="127.0.0.1", path="/")

        install(token_a)
        assert browser.get(SESSION).json() == session_a
        old = [
            pool.submit(browser.get, path, headers={HEADER: session_a["session_id"]})
            for path in paths
        ]
        try:
            for path in paths:
                assert captured[path].wait(10), f"Old session did not reach upstream: {path}"
            install(token_b)
            assert browser.get(SESSION).json() == session_b
            editor.request(
                "POST", "/api/v1/auth/logout", 204, headers={"Authorization": f"Bearer {token_a}"}
            )
        finally:
            release.set()
        responses = [future.result(timeout=15) for future in old]
        assert statuses == dict.fromkeys(paths, 401)
        assert [response.status_code for response in responses] == [401, 401]
        assert all(response.headers["Cache-Control"] == "no-store" for response in responses)
        assert ["Set-Cookie" in response.headers for response in responses] == [False, False]
        kept_cookie = browser.cookies.get(COOKIE, domain="127.0.0.1", path="/") == token_b
        assert kept_cookie
        assert browser.get(SESSION).json() == session_b

        # A stale UI key cannot read a different session's data, but B can
        # read both exact resources and A's revoked bearer is still unauthorized.
        for path, key, expected in zip(
            paths, ("versions", "version"), ([version], version), strict=True
        ):
            mismatch = browser.get(path, headers={HEADER: session_a["session_id"]})
            assert mismatch.status_code == 401 and key not in mismatch.json()
            assert "Set-Cookie" not in mismatch.headers
            current = browser.get(path, headers={HEADER: session_b["session_id"]})
            assert current.status_code == 200 and current.json()[key] == expected
        assert browser.get(SESSION).json() == session_b
        for path in paths:
            editor.request("GET", path, 401, headers={"Authorization": f"Bearer {token_a}"})
    assert project.get("/scene-objects").content == canonical.content
    assert project.get("/scene-objects").headers["etag"] == canonical.headers["etag"]


@pytest.mark.skipif(
    os.environ.get("CP_TEST_PROPOSAL_PROXY") != "1",
    reason="requires a production Next build",
)
def test_private_read_preflight_distinguishes_denial_from_outage(tmp_path):
    session_id = "00000000-0000-4000-8000-000000000001"
    other_id = "00000000-0000-4000-8000-000000000002"
    session = {"session_id": session_id, "username": "editor", "user_id": "same-editor"}
    valid = json.dumps(session).encode()
    paths = (
        "/api/v1/projects/p/comment-pins/pin/thread/scene-proposals",
        "/api/v1/projects/p/comment-pins/pin/thread/scene-proposals/exact-version",
    )
    calls = []
    status, body = 200, valid

    class Authority(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            self.dispatch()

        def do_POST(self):
            self.dispatch()

        def dispatch(self):
            calls.append((self.command, self.path, self.headers.get("Authorization")))
            if self.path == SESSION and status is None:
                self.connection.shutdown(socket.SHUT_RDWR)
                self.connection.close()
                return
            response_status, payload = (status, body) if self.path == SESSION else (200, b"{}")
            self.send_response(response_status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    jar = CookieJar(policy=DefaultCookiePolicy(secure_protocols=("http", "https")))
    with ThreadingHTTPServer(("127.0.0.1", 0), Authority) as authority:
        thread = Thread(target=authority.serve_forever, daemon=True)
        thread.start()
        try:
            with (
                running_next(f"http://127.0.0.1:{authority.server_port}", tmp_path) as origin,
                httpx.Client(base_url=origin, trust_env=False, cookies=jar, timeout=10) as browser,
            ):
                browser.cookies.set(COOKIE, "test-bearer", domain="127.0.0.1", path="/")
                preflight = [("GET", SESSION, "Bearer test-bearer")]
                observed = {}
                cases = (
                    ("upstream 503", 503, b"{}", session_id, 503),
                    ("transport lost", None, b"", session_id, 502),
                    ("malformed JSON", 200, b"{", session_id, 502),
                    ("invalid session payload", 200, b'{"session_id":"invalid"}', session_id, 502),
                    (
                        "incomplete session payload",
                        200,
                        json.dumps({"session_id": other_id}).encode(),
                        session_id,
                        502,
                    ),
                    ("unexpected status", 404, b"{}", session_id, 502),
                    ("upstream denial", 401, b"{}", session_id, 401),
                    ("different session", 200, valid, other_id, 401),
                    ("missing expectation", 200, valid, None, 401),
                    ("malformed expectation", 200, valid, "not-a-session", 401),
                    ("missing cookie", 200, valid, session_id, 401),
                )
                for name, response_status, payload, expected_session, _ in cases:
                    status, body = response_status, payload
                    headers = {HEADER: expected_session} if expected_session is not None else {}
                    if name == "missing cookie":
                        headers["Cookie"] = ""
                    for method, path in (
                        ("GET", paths[0]),
                        ("GET", paths[1]),
                        ("POST", paths[1] + "/apply"),
                    ):
                        calls.clear()
                        response = browser.request(
                            method, path, headers={"Origin": origin, **headers}
                        )
                        observed[name, method, path] = (response.status_code, calls.copy())
                        assert "Set-Cookie" not in response.headers
                        assert response.headers["Cache-Control"] == "no-store"
                        if method == "POST":
                            assert response.json()["code"] == "reviewed_comment_session_unverified"
                    assert browser.cookies.get(COOKIE) == "test-bearer"
                expected_results = {
                    (name, method, path): (
                        409 if method == "POST" else expected,
                        [] if name.startswith(("missing", "malformed expectation")) else preflight,
                    )
                    for name, _, _, _, expected in cases
                    for method, path in (
                        ("GET", paths[0]),
                        ("GET", paths[1]),
                        ("POST", paths[1] + "/apply"),
                    )
                }
                mismatches = {
                    key: (actual, expected_results[key])
                    for key, actual in observed.items()
                    if actual != expected_results[key]
                }
                assert not mismatches, json.dumps(
                    [(*key, *pair) for key, pair in mismatches.items()]
                )
                status, body = 200, valid
                assert browser.get(SESSION).json() == session
                for path in paths:
                    calls.clear()
                    assert browser.get(path, headers={HEADER: session_id}).status_code == 200
                    assert calls == [*preflight, ("GET", path, "Bearer test-bearer")]
        finally:
            authority.shutdown()
            thread.join(timeout=5)
