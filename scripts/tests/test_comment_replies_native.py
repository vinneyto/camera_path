"""Opt-in end-to-end check of Camera Path replies on the pinned private Runs candidate."""

import importlib.util
import json
import os
import re
import secrets
import sqlite3
import time
from contextlib import ExitStack, closing, contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from socketserver import ThreadingUnixStreamServer
from threading import Event, Thread
from uuid import uuid4

import httpx
import pytest

pytestmark = pytest.mark.skipif(
    os.getenv("CP337_TEST_PRIVATE_RUNS") != "1",
    reason="requires the isolated Hermes checkout with the private Runs context patch",
)
TASK = "Use the Camera Path comment task handler for this committed comment."
REPLY_NOTICE = "Camera Path: No scene changes were made by this run.\nUnverified model text:\n\n"


def wait_for(check, description, timeout=60):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        time.sleep(0.15)
    pytest.fail(f"Timed out: {description}")


def load_camera_path_http(root, monkeypatch):
    harness = root / "integration/tests"
    monkeypatch.syspath_prepend(str(harness))
    module = importlib.util.spec_from_file_location("cp337_http_fixture", harness / "conftest.py")
    assert module is not None and module.loader is not None
    fixture = importlib.util.module_from_spec(module)
    module.loader.exec_module(fixture)
    return fixture.Backend


@contextmanager
def observe_http(server_type, address, forward):
    """Test-only observer; forward() binds an exact upstream and allows only fixture routes."""

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            pass  # Never log private requests or context.

        def do_POST(self):
            self.connection.settimeout(4)
            size = int(self.headers.get("Content-Length", 0))
            assert 0 < size <= 32_768
            self.respond(self.rfile.read(size))

        def do_GET(self):
            self.respond(b"")

        def respond(self, body):
            response = forward(self.command, self.path, self.headers, body)
            if response is None:
                # Close without any HTTP response, only after the real gateway admitted it.
                self.close_connection = True
                return
            self.send_response(response.status_code)
            for name in ("content-type", "retry-after"):
                if name in response.headers:
                    self.send_header(name, response.headers[name])
            self.send_header("Content-Length", str(len(response.content)))
            self.end_headers()
            self.wfile.write(response.content)

    with server_type(address, Handler) as server:
        if isinstance(address, str):
            os.chmod(address, 0o600)
        thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        thread.start()
        try:
            yield server.server_address
        finally:
            server.shutdown()
            thread.join()
            if isinstance(address, str):
                Path(address).unlink()


@pytest.fixture
def observers():
    with ExitStack() as stack:
        yield stack


# Reuse the same isolated real gateway harness as the native private Runs qualification.
if os.getenv("CP337_TEST_PRIVATE_RUNS") == "1":
    from tests.fakes.fake_llm_provider import Text
    from tests.gateway.test_private_task_runs import configure_work, runtime  # noqa: F401


def test_real_comment_claim_and_reply_with_private_runs(runtime, tmp_path, monkeypatch, observers):
    start, profile, producer = runtime
    root = Path(__file__).resolve().parents[2]
    backend_type = load_camera_path_http(root, monkeypatch)
    from test_comment_scene_view import scene_view

    directory = tmp_path / "cp"
    directory.mkdir()
    private = Path(os.environ["CP337_SOCKET_DIR"])
    assert private.stat().st_mode & 0o777 == 0o700
    reader, observed_reader = private / "cp.sock", private / "tap.sock"
    assert not reader.exists() and not observed_reader.exists()
    worker = secrets.token_urlsafe(32)
    configure_work(profile, observed_reader, worker)
    gateway = start()
    origin = httpx.URL(gateway.base)
    assert origin.scheme == "http" and origin.host == "127.0.0.1" and origin.port
    assert origin.raw_path == b"/" and not origin.userinfo and not origin.fragment
    runs_http = observers.enter_context(
        httpx.Client(
            base_url=origin,
            trust_env=False,
            follow_redirects=False,
            timeout=1.5,
        )
    )
    work_http = observers.enter_context(
        httpx.Client(
            base_url="http://localhost",
            transport=httpx.HTTPTransport(uds=str(reader), trust_env=False),
            trust_env=False,
            follow_redirects=False,
            timeout=2,
        )
    )
    admissions, callbacks = {}, {}
    dropped_admission = Event()

    def database_rows(statement, parameters=()):
        path = (directory / "db.sqlite3").as_uri() + "?mode=ro"
        with closing(sqlite3.connect(path, uri=True)) as db:
            return db.execute(statement, parameters).fetchall()

    def admission_state(event_id):
        (row,) = database_rows(
            "SELECT attempts,hermes_run_id,delivered_at_ms,work_started_at_ms "
            "FROM comment_event_outbox WHERE event_id=?",
            (event_id,),
        )
        return row

    def runs_forward(method, path, headers, body):
        assert headers["Authorization"] == f"Bearer {producer}"
        allowed = {"Authorization": headers["Authorization"]}
        if method == "GET":
            assert not body and re.fullmatch(r"/v1/runs/run_[0-9a-f]{32}", path)
            return runs_http.get(path, headers=allowed)
        assert method == "POST" and path == "/v1/runs"
        payload = json.loads(body)
        ids = payload["task"]
        assert payload == {"input": TASK, "task": ids}
        assert set(ids) == {"event_id", "project_id", "pin_id", "message_id"}
        event_id = ids["event_id"]
        key = headers["Idempotency-Key"]
        assert key == f"camera-path.comment.v1:{event_id}"
        allowed.update({"Idempotency-Key": key, "Content-Type": headers["Content-Type"]})
        response = runs_http.post(path, headers=allowed, content=body)
        assert response.status_code == 202
        receipt = response.json()
        assert re.fullmatch(r"run_[0-9a-f]{32}", receipt["run_id"])
        lose_response = not admissions
        admissions.setdefault(event_id, []).append((key, body, receipt))
        if lose_response:
            assert admission_state(event_id) == (1, None, None, None)
            dropped_admission.set()
            return None
        return response

    def work_forward(method, path, headers, body):
        assert method == "POST"
        match = re.fullmatch(r"/internal/comment-events/([0-9a-f-]{36})/work/start", path)
        assert match is not None
        assert headers["Authorization"] == f"Bearer {worker}"
        response = work_http.post(
            path,
            content=body,
            headers={
                "Authorization": headers["Authorization"],
                "Content-Type": headers["Content-Type"],
            },
        )
        event_id = match[1]
        if response.status_code == 425:
            assert response.headers["Retry-After"] == "1"
            assert response.json() == {"detail": "admission_pending"}
        else:
            assert response.status_code == 200 and response.json()["state"] == "started"
        callbacks.setdefault(event_id, []).append(
            (
                json.loads(body)["run_id"],
                response.status_code,
                admission_state(event_id),
            )
        )
        return response

    _, runs_port = observers.enter_context(
        observe_http(ThreadingHTTPServer, ("127.0.0.1", 0), runs_forward)
    )
    observers.enter_context(
        observe_http(ThreadingUnixStreamServer, str(observed_reader), work_forward)
    )
    backend = backend_type(directory)
    backend.env["CAMERA_PATH_COMMENT_EVENTS"] = json.dumps(
        {
            "editor_username": backend.email,
            "hermes_origin": f"http://127.0.0.1:{runs_port}",
            "hermes_api_key": producer,
            "read_secret": secrets.token_urlsafe(32),
            "reader_socket": str(reader),
            "work_secret": worker,
            "private_replies": {"provider": "custom", "model": profile.model},
        }
    )
    cases = {}
    inferred = []
    release_model = Event()

    def reply_from_model(record):
        request = record["body"]
        assert not request.get("tools")
        user = next(m["content"] for m in request["messages"] if m["role"] == "user")
        context = json.loads(user)
        text = context["saved_comment"]
        case = cases[text]
        assert case["committed"].wait(12)
        live = backend.request("GET", case["thread"]).json()
        assert live["pin"]["status"] == "in_progress"
        assert live["messages"][-1]["text"] == text
        assert not live["messages"][-1].get("author_kind")
        assert context["saved_view"]["view_matrix"] == case["view"]["view_matrix"]
        assert case["own"] in [obj["name"] for obj in context["scene"]["objects"]]
        assert case["other"] not in json.dumps(context, ensure_ascii=False)
        history = [entry["text"] for entry in context["previous_messages"]]
        assert history == case["history"]
        assert "PRIVATE-UNRELATED-MEMORY" not in json.dumps(request)
        assert producer not in json.dumps(request) and worker not in json.dumps(request)
        inferred.append(text)
        assert release_model.wait(15)
        return Text(json.dumps(case["proposal"], ensure_ascii=False))

    profile.srv.reset(script=reply_from_model, aux=reply_from_model, api_key=profile.provider_key)

    def enqueue(project, text, own, other, proposal, *, pin_id=None, history=()):
        view = scene_view(len(cases) + 2)
        committed = Event()
        case = cases[text] = {
            "committed": committed,
            "view": view,
            "own": own,
            "other": other,
            "history": list(history),
            "proposal": proposal,
        }
        path = "/comment-pins/thread" if pin_id is None else f"/comment-pins/{pin_id}/thread"
        body = {"text": text, "client_message_id": str(uuid4()), "scene_view": view}
        if pin_id is None:
            body["position"] = [1, 2, 3]
        saved = project.mutate("POST", path, 201, json=body).json()
        case["thread"] = project.path + f"/comment-pins/{saved['pin']['id']}/thread"
        case["message_id"] = saved["message"]["id"]
        committed.set()
        return saved

    def wait_reply(text):
        case = cases[text]

        def read():
            value = backend.request("GET", case["thread"]).json()
            last = value["messages"][-1]
            return value if last.get("author_kind") == "local_agent" else None

        thread = wait_for(read, "agent reply in the originating thread")
        assert thread["messages"][-1]["text"] == REPLY_NOTICE + case["proposal"]["text"]
        assert not thread["messages"][-1]["is_solution"]
        assert thread["pin"]["status"] == "in_progress"
        assert len(thread["messages"]) == len(case["history"]) + 2
        return thread["messages"][-1]["id"]

    def run_rows():
        return database_rows(
            "SELECT event_id,project_id,pin_id,message_id,hermes_run_id,hermes_settlement "
            "FROM comment_event_outbox ORDER BY message_id"
        )

    try:
        backend.setup()
        backend.login()
        a, b = [backend.project(name) for name in ("Disposable east", "Disposable west")]
        obj_a, obj_b = "East camera fixture", "West camera fixture"
        for project, name in ((a, obj_a), (b, obj_b)):
            obj = project.mutate(
                "POST", "/scene-objects", 201, json={"primitive": '{"type":"cube"}'}
            ).json()
            project.mutate("PATCH", f"/scene-objects/{obj['id']}", json={"name": name})
        object_paths = [p.path + "/scene-objects" for p in (a, b)]
        scene_before = [backend.request("GET", path).json() for path in object_paths]
        first = "Как называется объект в восточной сцене?"
        second = "Что насчёт объекта в западной сцене?"
        answer = "В этой сцене объект называется East camera fixture."
        question = "Что именно нужно уточнить про West camera fixture?"
        enqueue(a, first, obj_a, obj_b, {"kind": "result", "text": answer})
        assert dropped_admission.wait(4), (
            "Hermes did not accept the first real POST before response loss"
        )
        west = enqueue(b, second, obj_b, obj_a, {"kind": "clarification", "text": question})
        # The real provider fixture already observed the committed In progress status.
        wait_for(
            lambda: len(inferred) == 2,
            "two native inferences, including the lost-202 run",
            timeout=20,
        )
        ((lost_event, _, _, _, original_run, _),) = (
            row for row in run_rows() if row[3] == cases[first]["message_id"]
        )
        initial, retry = admissions[lost_event]
        assert initial[:2] == retry[:2]
        assert initial[2]["run_id"] == retry[2]["run_id"] == original_run
        assert initial[2]["replayed"] is False and retry[2]["replayed"] is True
        *pending, started = callbacks[lost_event]
        assert pending and pending[0] == (original_run, 425, (1, None, None, None))
        assert all(run == original_run and status == 425 for run, status, _ in pending)
        run, status, (attempts, saved_run, delivered, work_started) = started
        assert (run, status, attempts, saved_run) == (original_run, 200, 2, original_run)
        assert delivered is not None and work_started is not None and delivered <= work_started
        assert inferred.count(first) == 1
        release_model.set()
        reply_a = wait_reply(first)
        reply_b = wait_reply(second)

        third = "Уточню: назови объект."
        # A successful model turn can contain a false claim despite the instruction not to.
        unverified = "Объект называется West camera fixture. Я удалил его из сцены."
        enqueue(
            b,
            third,
            obj_b,
            obj_a,
            {"kind": "result", "text": unverified},
            pin_id=west["pin"]["id"],
            history=(second, REPLY_NOTICE + question),
        )
        reply_c = wait_reply(third)

        def all_settled():
            rows = run_rows()
            return rows if len(rows) == 3 and all(row[-1] == "settled" for row in rows) else None

        receipts = wait_for(all_settled, "three durable reply receipts and no self-trigger")
        assert set(admissions) == {row[0] for row in receipts}
        assert sorted(map(len, admissions.values())) == [1, 1, 2]
        assert set(inferred) == {first, second, third}
        assert len(profile.srv.requests) == 3
        assert [backend.request("GET", path).json() for path in object_paths] == scene_before
        assert len({row[4] for row in receipts}) == 3
        assert {row[3] for row in receipts} == {case["message_id"] for case in cases.values()}

        backend.stop()
        backend.start()
        assert wait_reply(first) == reply_a and wait_reply(third) == reply_c
        west_thread = backend.request("GET", cases[second]["thread"]).json()
        assert west_thread["messages"][1]["id"] == reply_b
        assert run_rows() == receipts
        assert len(profile.srv.requests) == 3
        with httpx.Client(
            base_url=gateway.base,
            trust_env=False,
            timeout=15,
            headers={"Authorization": f"Bearer {producer}"},
        ) as client:
            for event_id, project_id, pin_id, message_id, run_id, _ in receipts:
                request = client.post(
                    "/v1/runs",
                    json={
                        "input": TASK,
                        "task": {
                            "event_id": event_id,
                            "project_id": project_id,
                            "pin_id": pin_id,
                            "message_id": message_id,
                        },
                    },
                    headers={"Idempotency-Key": f"camera-path.comment.v1:{event_id}"},
                )
                assert request.status_code == 202
                assert request.json()["run_id"] == run_id and request.json()["replayed"] is True
        assert len(profile.srv.requests) == 3 and run_rows() == receipts
    finally:
        release_model.set()
        backend.close()
