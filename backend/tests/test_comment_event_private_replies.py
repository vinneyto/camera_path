import asyncio
import json
from uuid import uuid4

import pytest
from pydantic import ValidationError
from test_comment_event_work import WORKER, work_path, work_settings
from test_comment_events import (
    PRIVATE_TEXT,
    TASK,
    accepted,
    bearer,
    client_for,
    message,
    origin,
    outbox,
    pins_path,
    private_http,
    public_http,
    runs_response,
    start_http,
    submit,
)
from test_comment_events import rig as rig
from test_comment_events import sockets as sockets

from camera_path.api import create_app
from camera_path.comment_event_server import serve_comment_reader
from camera_path.models import Project
from camera_path.services import comment_events
from camera_path.services.comment_event_work import CommentEventWork

PRODUCER = "12345678" * 8
ROUTE = {"provider": "fixture-provider", "model": "fixture/text-model"}
KIND = "camera-path.comment.v1"
REPLY_NOTICE = "Camera Path: No scene changes were made by this run.\nUnverified model text:\n\n"


def settings_for(tmp_path, sockets, hermes_origin, **fields):
    return work_settings(tmp_path, sockets, hermes_origin, **({
        "hermes_api_key": PRODUCER,
        "private_replies": ROUTE,
    } | fields))


def test_private_replies_require_a_dedicated_producer_work_secret_and_route(tmp_path, sockets):
    local = "http://127.0.0.1:1"
    cfg = settings_for(tmp_path, sockets, local).comment_events
    assert cfg.private_replies.provider == ROUTE["provider"]
    for overrides in (
        {"reader_socket": None},
        {"work_secret": None},
        {"work_secret": PRODUCER},
        {"hermes_api_key": "ordinary-hermes-key"},
        {"private_replies": {"provider": "fixture-provider"}},
        {"private_replies": ROUTE | {"model": " "}},
    ):
        with pytest.raises(ValidationError):
            settings_for(tmp_path, sockets, local, **overrides)


def terminal(ids, run_id, proposal, **fields):
    return {
        "object": "hermes.run",
        "task": {"kind": KIND, **ids},
        "run_id": run_id,
        "session_id": None,
        "status": "completed",
        "completed": True,
        "partial": False,
        "interrupted": False,
        "runtime": ROUTE,
        "output": json.dumps(proposal),
    } | fields


def status_response(body):
    return runs_response(200, json.dumps(body).encode())


async def await_row(repo, message_id, condition):
    async with asyncio.timeout(5):
        while True:
            row = next(r for r in await outbox(repo) if r["message_id"] == message_id)
            if condition(row):
                return row
            await asyncio.sleep(0.01)


async def test_private_replies_real_http_race_interleaved_threads_and_followup(
    rig, tmp_path, sockets, monkeypatch,
):
    repo, project, _, old_public, editor = rig
    older = await submit(old_public, pins_path(project) + "/thread", editor, message(first=True))
    legacy, = await outbox(repo)
    other = await repo.create(Project(name="Other private thread"))
    posts, runs, completions = [], {}, {}
    early_start = asyncio.Queue()
    poll_delays = []
    clock = comment_events.now_ms() + 10_000
    monkeypatch.setattr(comment_events, "now_ms", lambda: clock)

    async def observe(line, headers, body):
        assert headers["authorization"] == f"Bearer {PRODUCER}"
        assert headers["accept-encoding"] == "identity"
        method, path, _ = line.split()
        if method == "POST":
            assert path == "/v1/runs"
            obj = json.loads(body)
            ids = obj["task"]
            assert set(ids) == {"event_id", "project_id", "pin_id", "message_id"}
            assert obj == {"task": ids, "input": TASK.rstrip("\n")}
            assert PRIVATE_TEXT.encode() not in body
            assert headers["idempotency-key"] == f"{KIND}:{ids['event_id']}"
            run_id = "run_" + uuid4().hex
            runs[run_id] = ids
            posts.append(ids)
            if len(posts) == 1:
                async with private_http(sockets) as uds:
                    response = await uds.post(
                        work_path(ids) + "/start", headers=bearer(WORKER), json={"run_id": run_id},
                    )
                await early_start.put(response)
            return accepted(run_id)
        assert method == "GET" and path.startswith("/v1/runs/") and not body
        run_id = path.removeprefix("/v1/runs/")
        ids = runs[run_id]
        if run_id in completions:
            return status_response(terminal(ids, run_id, completions[run_id]))
        poll_delays.append(run_id)
        return status_response({
            "run_id": run_id, "task": {"kind": KIND, **ids},
            "session_id": None, "status": "running",
        })

    async with await start_http(observe) as server:
        cfg = settings_for(tmp_path, sockets, origin(server))
        app = create_app(cfg, repo)
        async with public_http(app) as public, private_http(sockets) as uds:
            async def begin(proj):
                result = await submit(
                    public, pins_path(proj) + "/thread", editor, message(first=True)
                )
                assert result.status_code == 201
                return result.json()["message"]["id"], result.json()["pin"]["id"]

            async def claim(row, run):
                result = await uds.post(work_path(row) + "/start", headers=bearer(WORKER),
                                        json={"run_id": run})
                assert result.status_code == 200 and result.json()["state"] == "started"
                assert result.json()["event"]["version"] == 3
                assert result.json()["message"]["id"] == row["message_id"]
                return result.json()

            def thread(proj, pin):
                return f"{pins_path(proj)}/{pin}/thread"

            msg_a, pin_a = await begin(project)
            premature = await asyncio.wait_for(early_start.get(), 5)
            assert premature.status_code == 425
            assert premature.json() == {"detail": "admission_pending"}
            msg_b, pin_b = await begin(other)
            a = await await_row(repo, msg_a, lambda r: r["hermes_run_id"] in poll_delays)
            b = await await_row(repo, msg_b, lambda r: r["hermes_run_id"] in poll_delays)
            run_a, run_b = a["hermes_run_id"], b["hermes_run_id"]
            current_a = await public.get(thread(project, pin_a), headers=editor)
            assert current_a.json()["pin"]["status"] == "not_in_progress"
            assert [m["id"] for m in current_a.json()["messages"]] == [msg_a]
            await claim(b, run_b)
            await claim(a, run_a)
            question = {"kind": "clarification", "text": "Which camera angle?"}
            bypass = await uds.post(work_path(a) + "/reply", headers=bearer(WORKER),
                                    json={"run_id": run_a, **question})
            assert bypass.status_code == 403
            completions[run_b] = {"kind": "result", "text": "Other thread result."}
            completions[run_a] = question
            clock = max(a["next_attempt_ms"], b["next_attempt_ms"])
            for msg in (msg_a, msg_b):
                await await_row(repo, msg, lambda r: r["hermes_settlement"] == "settled")
            first = (await public.get(thread(project, pin_a), headers=editor)).json()
            second = (await public.get(thread(other, pin_b), headers=editor)).json()
            assert [m["text"] for m in first["messages"]] == [
                PRIVATE_TEXT, REPLY_NOTICE + question["text"],
            ]
            assert [m["text"] for m in second["messages"]] == [
                PRIVATE_TEXT, REPLY_NOTICE + "Other thread result.",
            ]
            for result in (first, second):
                reply = result["messages"][-1]
                assert reply["author_kind"] == "local_agent" and reply["is_solution"] is False
                assert result["pin"]["status"] == "in_progress"
            assert older.status_code == 201 and legacy in await outbox(repo)
            assert len(posts) == 2

            follow = await submit(public, thread(project, pin_a), editor,
                                  message(text="The one in my saved view."))
            assert follow.status_code == 201
            follow_id = follow.json()["message"]["id"]
            f = await await_row(repo, follow_id, lambda r: r["hermes_run_id"] in poll_delays)
            follow_run = f["hermes_run_id"]
            context = await claim(f, follow_run)
            assert [m["id"] for m in context["history"]] == [msg_a, first["messages"][-1]["id"]]
            assert context["history"][-1]["text"] == REPLY_NOTICE + question["text"]
            completions[follow_run] = {
                "kind": "result", "text": "Thanks. I can describe that angle.",
            }
            clock = f["next_attempt_ms"]
            await await_row(repo, follow_id, lambda r: r["hermes_settlement"] == "settled")
            before = (await public.get(thread(project, pin_a), headers=editor)).json()
            assert [m["text"] for m in before["messages"]] == [
                PRIVATE_TEXT, REPLY_NOTICE + question["text"], "The one in my saved view.",
                REPLY_NOTICE + completions[follow_run]["text"],
            ]
            assert before["messages"][-1]["author_kind"] == "local_agent"

        restarted = create_app(cfg, repo)
        async with restarted.router.lifespan_context(restarted), client_for(restarted) as client:
            clock += 300_000
            events, _, work = event_services(restarted)
            async with events.client() as hermes:
                assert not await events.dispatch_once(hermes)
                assert not await events.settle_once(hermes, work)
            assert (await client.get(thread(project, pin_a), headers=editor)).json() == before
            assert len(posts) == 3 and len(await outbox(repo)) == 4


def event_services(app):
    events, threads = app.state.comment_events, app.state.comment_threads
    return events, threads, CommentEventWork(events, threads, WORKER)


async def test_private_status_and_proposal_failures_stop_without_writing(
    rig, tmp_path, sockets, monkeypatch,
):
    repo, project, _, _, editor = rig
    clock = comment_events.now_ms() + 10_000
    monkeypatch.setattr(comment_events, "now_ms", lambda: clock)
    requests, ledger = [], {}
    valid = {"kind": "result", "text": "Candidate, never written."}

    async def observe(line, headers, body):
        assert headers["authorization"] == f"Bearer {PRODUCER}"
        method, path, _ = line.split()
        requests.append((method, path))
        if method == "POST":
            run = "run_" + uuid4().hex
            ledger[run] = json.loads(body)["task"]
            return accepted(run)
        run = path.removeprefix("/v1/runs/")
        return terminal_reply(terminal(ledger[run], run, valid))

    def update(**fields):
        return lambda state: status_response(state | fields)

    def wrong_task(**fields):
        return lambda state: status_response(state | {"task": state["task"] | fields})

    def missing_session(state):
        state.pop("session_id")
        return status_response(state)

    cases = [
        ("run_unavailable", lambda _: runs_response(404, b'{}')),
        ("status_rejected", lambda _: runs_response(403, b'{}')),
        ("invalid_status", lambda _: runs_response(200, b'{"status":')),
        ("invalid_status", lambda _: runs_response(200, b" " * 65_537)),
        ("identity_mismatch", update(run_id="run_" + uuid4().hex,
                                     status="queued", pre_inference_pending=True)),
        ("identity_mismatch", update(session_id="unrelated-session",
                                     status="queued", pre_inference_pending=True)),
        ("identity_mismatch", missing_session),
        ("identity_mismatch", wrong_task(kind="another.task")),
        *(("identity_mismatch", wrong_task(**{field: str(uuid4())}))
          for field in ("event_id", "project_id", "pin_id", "message_id")),
        ("runtime_mismatch", update(runtime=ROUTE | {"provider": "fallback"})),
        ("runtime_mismatch", update(runtime=ROUTE | {"model": "another-model"})),
        ("run_failed", update(status="failed", pre_inference_pending=True)),
        ("run_cancelled", update(status="cancelled", pre_inference_pending=True)),
        ("run_interrupted", update(status="interrupted", pre_inference_pending=True)),
        ("invalid_status", update(status="unexpected")),
        ("invalid_status", update(completed=1)),
        ("invalid_status", update(partial=True)),
        ("invalid_status", update(interrupted=True)),
        ("invalid_proposal", update(output='{"kind":"result","text":"x","text":"y"}')),
        ("invalid_proposal", update(output='{"kind":"result","text":"x"} {}')),
        ("invalid_proposal", update(output='```json\n{"kind":"result","text":"x"}\n```')),
        ("invalid_proposal", update(output='{"kind":"result","text":"x","pin_id":"target"}')),
        ("invalid_proposal", update(output='{"kind":"noop","text":"x"}')),
        ("invalid_proposal", update(output='{"kind":"clarification","text":"   "}')),
        ("invalid_proposal", update(output=r'{"kind":"result","text":"\ud800"}')),
        ("invalid_proposal", update(output=r'{"kind":"result","text":"x\u0000y"}')),
        ("invalid_proposal", update(output=json.dumps(valid | {"text": "x" * 2001}))),
        ("invalid_proposal", update(output=" " * 32_769)),
        ("work_not_started", status_response),
        ("expired", status_response),
    ]
    async with await start_http(observe) as server:
        cfg = settings_for(tmp_path, sockets, origin(server))
        app = create_app(cfg, repo)
        events, threads, work = event_services(app)
        async with (
            client_for(app) as public,
            serve_comment_reader(sockets, events, threads.annotations, work),
            private_http(sockets) as uds,
            events.client() as hermes,
        ):
            for expected, reply in cases:
                n = len(requests)
                terminal_reply = reply
                current = await submit(
                    public, pins_path(project) + "/thread", editor, message(first=True)
                )
                assert current.status_code == 201
                msg = current.json()["message"]["id"]
                pin = current.json()["pin"]["id"]
                thread = f"{pins_path(project)}/{pin}/thread"
                assert await events.dispatch_once(hermes)
                row = await await_row(repo, msg, lambda r: r["delivered_at_ms"] is not None)
                run = row["hermes_run_id"]
                start = work_path(row) + "/start"
                should_claim = expected not in {
                    "work_not_started", "identity_mismatch", "run_failed", "run_cancelled",
                    "run_interrupted",
                }
                if should_claim:
                    result = await uds.post(start, headers=bearer(WORKER), json={"run_id": run})
                    assert result.status_code == 200
                if expected == "expired":
                    clock = row["created_at_ms"] + comment_events.MAX_EVENT_AGE_MS
                assert await events.settle_once(hermes, work)
                result = await await_row(repo, msg, lambda r: r["hermes_settlement"] is not None)
                assert result["hermes_settlement"] == expected
                assert result["hermes_run_id"] == run and result["attempts"] == 1
                assert result["work_reply_kind"] is None
                clock = result["next_attempt_ms"]
                assert not await events.dispatch_once(hermes)
                assert not await events.settle_once(hermes, work)
                expected_requests = [("POST", "/v1/runs")]
                if expected != "expired":
                    expected_requests.append(("GET", "/v1/runs/" + run))
                assert requests[n:] == expected_requests
                assert (await uds.post(start, headers=bearer(WORKER),
                                       json={"run_id": run})).status_code == 404
                snapshot = (await public.get(thread, headers=editor)).json()
                assert snapshot["messages"] == [current.json()["message"]]
                assert snapshot["pin"]["status"] == (
                    "in_progress" if should_claim else "not_in_progress"
                )


@pytest.mark.parametrize("defer_replay", [False, True], ids=["early-replay", "deferred-replay"])
async def test_private_replies_resume_ambiguous_admission_and_committed_reply(
    rig, tmp_path, sockets, monkeypatch, defer_replay,
):
    repo, project, _, _, editor = rig
    clock = comment_events.now_ms() + 10_000
    monkeypatch.setattr(comment_events, "now_ms", lambda: clock)
    run = "run_" + uuid4().hex
    posts, polls = [], []
    # Deliberately contradict the scope in untrusted prose, at the proposal size bound.
    claim_text = "Я удалил камеру.\n<script>Not markup.</script>".ljust(2000, "!")

    async def observe(line, headers, body):
        assert headers["authorization"] == f"Bearer {PRODUCER}"
        if line.startswith("POST "):
            posts.append((headers["idempotency-key"], body))
            if len(posts) == 1:
                return b""
            if defer_replay and len(posts) == 2:
                return runs_response(503, b'{}')
            return accepted(run, replayed=True)
        assert line == f"GET /v1/runs/{run} HTTP/1.1"
        polls.append(line)
        if len(polls) == 1:
            return runs_response(503, b'{}')
        if len(polls) == 2:
            return status_response(terminal(json.loads(posts[0][1])["task"], run, {
                "kind": "result", "text": claim_text,
            }))
        raise AssertionError("Already committed work must not depend on the Runs ledger")

    async with await start_http(observe) as server:
        cfg = settings_for(tmp_path, sockets, origin(server))
        app = create_app(cfg, repo)
        events, _, work = event_services(app)
        async with client_for(app) as public, events.client() as hermes:
            saved = await submit(
                public, pins_path(project) + "/thread", editor, message(first=True)
            )
            assert saved.status_code == 201
            assert await events.dispatch_once(hermes)
            assert not await events.settle_once(hermes, work)
        (lost,) = await outbox(repo)
        assert lost["hermes_run_id"] is None and lost["attempts"] == 1
        clock = lost["next_attempt_ms"]

        app = create_app(cfg, repo)
        events, threads, work = event_services(app)
        async with (
            serve_comment_reader(sockets, events, threads.annotations, work),
            events.client() as hermes,
            private_http(sockets) as uds,
        ):
            assert await events.dispatch_once(hermes)
            if defer_replay:
                (deferred,) = await outbox(repo)
                assert deferred["attempts"] == 2
                assert deferred["hermes_run_id"] is None and deferred["delivered_at_ms"] is None
                assert deferred["hermes_settlement"] is None
                pending = await uds.post(work_path(lost) + "/start", headers=bearer(WORKER),
                                         json={"run_id": run})
                assert pending.status_code == 425
                assert not await events.dispatch_once(hermes)
                assert not await events.settle_once(hermes, work)
                assert not polls
                clock = deferred["next_attempt_ms"]
                assert await events.dispatch_once(hermes)
            (admitted,) = await outbox(repo)
            assert admitted["hermes_run_id"] == run and admitted["attempts"] == 2 + defer_replay
            claim = await uds.post(work_path(lost) + "/start", headers=bearer(WORKER),
                                   json={"run_id": run})
            assert claim.status_code == 200
            assert await events.settle_once(hermes, work)

        (transient,) = await outbox(repo)
        assert transient["hermes_settlement"] is None
        assert transient["next_attempt_ms"] > clock

        async def stopped_before_readback(*args):
            raise asyncio.CancelledError

        app = create_app(cfg, repo)
        events, _, work = event_services(app)
        monkeypatch.setattr(work, "read_reply", stopped_before_readback)
        async with events.client() as hermes:
            assert not await events.dispatch_once(hermes)
            assert not await events.settle_once(hermes, work)
            clock = transient["next_attempt_ms"]
            with pytest.raises(asyncio.CancelledError):
                await events.settle_once(hermes, work)

        (committed,) = await outbox(repo)
        assert committed["work_reply_kind"] == "result" and committed["hermes_settlement"] is None
        clock = committed["created_at_ms"] + comment_events.MAX_EVENT_AGE_MS
        app = create_app(cfg, repo)
        events, _, work = event_services(app)
        async with client_for(app) as public, events.client() as hermes:
            assert await events.settle_once(hermes, work)  # Local readback, even after expiry.
            assert not await events.dispatch_once(hermes)
            assert not await events.settle_once(hermes, work)
            thread = f"{pins_path(project)}/{lost['pin_id']}/thread"
            contents = (await public.get(thread, headers=editor)).json()
            assert [m["text"] for m in contents["messages"]] == [
                PRIVATE_TEXT, REPLY_NOTICE + claim_text,
            ]
            assert contents["messages"][-1]["author_kind"] == "local_agent"
        (recovered,) = await outbox(repo)
        assert recovered["hermes_settlement"] == "settled"
        assert recovered["hermes_run_id"] == run and recovered["attempts"] == admitted["attempts"]
    assert len(polls) == 2 and len(posts) == 2 + defer_replay
    assert all(post == posts[0] for post in posts)


@pytest.mark.parametrize("case", [
    "resume", "lost-final-confirmation", "wrong-run", "not-replayed", "non-boolean-replay",
    "rejected", "ordinary-queue", "non-boolean-pending", "running", "wrong-task",
    "work-started", "attempt-limit", "event-age",
])
async def test_private_post_commit_confirmation(rig, tmp_path, sockets, monkeypatch, case):
    repo, project, _, _, editor = rig
    clock = comment_events.now_ms() + 10_000
    monkeypatch.setattr(comment_events, "now_ms", lambda: clock)
    run = "run_" + uuid4().hex
    posts, polls, reservations = [], [], []
    proposal = {"kind": "result", "text": "The original run completed."}
    complete_after = {"resume": 2, "lost-final-confirmation": comment_events.MAX_ATTEMPTS}.get(case)
    completed = None
    transient = [runs_response(429, b'{}'), b"", runs_response(503, b'{}')]
    settlement = {
        "resume": "settled",
        "lost-final-confirmation": "settled",
        "wrong-run": "invalid_confirmation",
        "not-replayed": "invalid_confirmation",
        "non-boolean-replay": "invalid_confirmation",
        "wrong-task": "identity_mismatch",
        "rejected": "confirmation_rejected",
        "event-age": "expired",
    }.get(case)

    async def start_work():
        async with private_http(sockets) as uds:
            result = await uds.post(work_path(ids) + "/start", headers=bearer(WORKER),
                                    json={"run_id": run})
        assert result.status_code == 200 and result.json()["state"] == "started"

    async def observe(line, headers, body):
        nonlocal clock, completed
        assert headers["authorization"] == f"Bearer {PRODUCER}"
        if line == "POST /v1/runs HTTP/1.1":
            posts.append((headers["idempotency-key"], body))
            if len(posts) == 1:
                return accepted(run)
            (reserved,) = await outbox(repo)
            assert reserved["hermes_run_id"] == run and reserved["work_started_at_ms"] is None
            assert reserved["delivered_at_ms"] == admitted["delivered_at_ms"]
            assert reserved["hermes_destination"] == admitted["hermes_destination"]
            assert reserved["attempts"] == len(posts) and reserved["next_attempt_ms"] > clock
            reservations.append(reserved["attempts"])
            if len(posts) == complete_after:
                await start_work()
                completed = terminal(ids, run, proposal)
                if case == "lost-final-confirmation":
                    # The authoritative result is ready, but the POST connection drops.
                    return b""
            if case == "wrong-run":
                return accepted("run_" + uuid4().hex, replayed=True)
            if case == "non-boolean-replay":
                return accepted(run, replayed=1)
            if case == "rejected":
                return runs_response(409, b'{}')
            if case in ("attempt-limit", "event-age", "lost-final-confirmation"):
                return transient[(len(posts) - 2) % len(transient)]
            return accepted(run, replayed=case != "not-replayed")
        assert line == f"GET /v1/runs/{run} HTTP/1.1" and not body
        polls.append(line)
        if completed is not None:
            return status_response(completed)
        if case == "work-started":
            # Race the status read: the reservation must recheck the DB, not the snapshot.
            await start_work()
        state = {
            "run_id": run, "session_id": None, "task": {"kind": KIND, **ids},
            "status": "running" if case == "running" else "queued",
        }
        if case == "wrong-task":
            state["task"]["message_id"] = str(uuid4())
        if case != "ordinary-queue":
            state["pre_inference_pending"] = 1 if case == "non-boolean-pending" else True
        if case == "event-age" and len(polls) == 2:
            # Age out while awaiting the second GET, not before entering settlement.
            clock = admitted["created_at_ms"] + comment_events.MAX_EVENT_AGE_MS
        return status_response(state)

    async with await start_http(observe) as server:
        cfg = settings_for(tmp_path, sockets, origin(server))
        app = create_app(cfg, repo)
        events, threads, work = event_services(app)
        async with (
            client_for(app) as public,
            serve_comment_reader(sockets, events, threads.annotations, work),
            events.client() as hermes,
        ):
            saved = await submit(
                public, pins_path(project) + "/thread", editor, message(first=True)
            )
            assert saved.status_code == 201 and await events.dispatch_once(hermes)
            (admitted,) = await outbox(repo)
            assert admitted["hermes_run_id"] == run and admitted["delivered_at_ms"] is not None
            ids = {key: admitted[key] for key in ("event_id", "project_id", "pin_id", "message_id")}
            assert posts == [(f"{KIND}:{ids['event_id']}", posts[0][1])]
            assert json.loads(posts[0][1]) == {"task": ids, "input": TASK.rstrip("\n")}

            # Recreate the producer between each settlement check, retaining only its store.
            checks = {"resume": 2, "lost-final-confirmation": comment_events.MAX_ATTEMPTS,
                      "attempt-limit": comment_events.MAX_ATTEMPTS + 1,
                      "event-age": 3}.get(case, 1)
            expiry = admitted["created_at_ms"] + comment_events.MAX_EVENT_AGE_MS
            for check in range(checks):
                events, _, work = event_services(create_app(cfg, repo))
                before, = await outbox(repo)
                if case == "event-age" and check == 1:
                    clock = expiry - 1
                elif case == "lost-final-confirmation" and check == checks - 2:
                    assert before["attempts"] == comment_events.MAX_ATTEMPTS - 1
                    clock = expiry - 100_000
                elif case == "lost-final-confirmation" and check == checks - 1:
                    # Use the normal settlement cadence, not the timestamp under test.
                    clock += 60_000
                else:
                    clock = max(clock, before["next_attempt_ms"])
                assert await events.settle_once(hermes, work)
                assert not await events.dispatch_once(hermes)
                assert not await events.settle_once(hermes, work)
            if case == "lost-final-confirmation":
                clock = expiry
                assert not await events.dispatch_once(hermes)
                assert not await events.settle_once(hermes, work)
            (result,) = await outbox(repo)
            expected_posts = {
                "resume": 2, "wrong-run": 2, "not-replayed": 2, "non-boolean-replay": 2,
                "rejected": 2, "attempt-limit": comment_events.MAX_ATTEMPTS, "event-age": 2,
                "lost-final-confirmation": comment_events.MAX_ATTEMPTS,
            }.get(case, 1)
            assert posts == [posts[0]] * expected_posts
            assert reservations == list(range(2, expected_posts + 1))
            assert len(polls) == checks - (case == "event-age")
            assert result["attempts"] == expected_posts
            assert result["hermes_settlement"] == settlement
            assert result["hermes_run_id"] == run
            assert result["delivered_at_ms"] == admitted["delivered_at_ms"]
            work_started = result["work_started_at_ms"] is not None
            assert work_started == (complete_after is not None or case == "work-started")
            thread = f"{pins_path(project)}/{ids['pin_id']}/thread"
            messages = (await public.get(thread, headers=editor)).json()["messages"]
            assert messages[0] == saved.json()["message"]
            if complete_after is not None:
                assert len(messages) == 2 and messages[1]["author_kind"] == "local_agent"
                assert messages[1]["text"] == REPLY_NOTICE + proposal["text"]
            else:
                assert len(messages) == 1
