"""Opt-in end-to-end check of Camera Path replies on the pinned private Runs candidate."""

import importlib.util
import json
import os
import secrets
import sqlite3
import time
from contextlib import closing
from pathlib import Path
from threading import Event
from uuid import uuid4

import httpx
import pytest

pytestmark = pytest.mark.skipif(
    os.getenv("CP337_TEST_PRIVATE_RUNS") != "1",
    reason="requires the isolated Hermes checkout with the private Runs context patch",
)
TASK = "Use the Camera Path comment task handler for this committed comment."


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


# Reuse the same isolated real gateway harness as the native private Runs qualification.
if os.getenv("CP337_TEST_PRIVATE_RUNS") == "1":
    from tests.fakes.fake_llm_provider import Text
    from tests.gateway.test_private_task_runs import configure_work, runtime  # noqa: F401


def test_real_comment_claim_and_reply_with_private_runs(runtime, tmp_path, monkeypatch):
    start, profile, producer = runtime
    root = Path(__file__).resolve().parents[2]
    backend_type = load_camera_path_http(root, monkeypatch)
    from test_comment_scene_view import scene_view

    directory = tmp_path / "cp"
    directory.mkdir()
    private = Path(os.environ["CP337_SOCKET_DIR"])
    assert private.stat().st_mode & 0o777 == 0o700
    reader = private / "cp.sock"
    assert not reader.exists()
    worker = secrets.token_urlsafe(32)
    configure_work(profile, reader, worker)
    gateway = start()
    backend = backend_type(directory)
    backend.env["CAMERA_PATH_COMMENT_EVENTS"] = json.dumps(
        {
            "editor_username": backend.email,
            "hermes_origin": gateway.base,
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
        assert thread["messages"][-1]["text"] == case["proposal"]["text"]
        assert not thread["messages"][-1]["is_solution"]
        assert thread["pin"]["status"] == "in_progress"
        assert len(thread["messages"]) == len(case["history"]) + 2
        return thread["messages"][-1]["id"]

    def run_rows():
        path = (directory / "db.sqlite3").as_uri() + "?mode=ro"
        with closing(sqlite3.connect(path, uri=True)) as db:
            return db.execute(
                "SELECT event_id,project_id,pin_id,message_id,hermes_run_id,hermes_settlement "
                "FROM comment_event_outbox ORDER BY message_id"
            ).fetchall()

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
        first = "Как называется объект в восточной сцене?"
        second = "Что насчёт объекта в западной сцене?"
        answer = "В этой сцене объект называется East camera fixture."
        question = "Что именно нужно уточнить про West camera fixture?"
        enqueue(a, first, obj_a, obj_b, {"kind": "result", "text": answer})
        west = enqueue(b, second, obj_b, obj_a, {"kind": "clarification", "text": question})
        # The real provider fixture already observed the committed In progress status.
        wait_for(lambda: len(inferred) == 2, "two native inferences after same-thread claims")
        release_model.set()
        reply_a = wait_reply(first)
        reply_b = wait_reply(second)

        third = "Уточню: назови объект."
        enqueue(
            b,
            third,
            obj_b,
            obj_a,
            {"kind": "result", "text": "West camera fixture."},
            pin_id=west["pin"]["id"],
            history=(second, question),
        )
        reply_c = wait_reply(third)

        def all_settled():
            rows = run_rows()
            return rows if len(rows) == 3 and all(row[-1] == "settled" for row in rows) else None

        receipts = wait_for(all_settled, "three durable reply receipts and no self-trigger")
        assert set(inferred) == {first, second, third}
        assert len(profile.srv.requests) == 3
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
