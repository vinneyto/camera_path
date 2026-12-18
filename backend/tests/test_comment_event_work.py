import asyncio
import json
from uuid import uuid4

import pytest
from pydantic import ValidationError
from sqlalchemy import text
from test_comment_events import (
    HERMES_KEY,
    OWNER,
    PRIVATE_TEXT,
    READER,
    accepted,
    annotation,
    bearer,
    client_for,
    message,
    origin,
    outbox,
    pins_path,
    private_http,
    public_http,
    settings_for,
    start_http,
    submit,
)
from test_comment_events import rig as rig
from test_comment_events import sockets as sockets

from camera_path.api import create_app
from camera_path.config import Settings
from camera_path.models import Project

WORKER = "different-dedicated-test-secret-for-comment-work"


def work_settings(tmp_path, socket_path, hermes_origin, **overrides):
    settings = settings_for(tmp_path, hermes_origin).model_dump()
    settings["comment_events"].update(
        {"reader_socket": socket_path, "work_secret": WORKER} | overrides
    )
    return Settings(_env_file=None, **settings)


def work_path(event):
    return f"/internal/comment-events/{event['event_id']}/work"


async def wait_admission(repo, event_id):
    async with asyncio.timeout(5):
        while True:
            for row in await outbox(repo):
                if row["event_id"] == event_id and row["delivered_at_ms"] is not None:
                    return row["hermes_run_id"]
            await asyncio.sleep(0.01)


async def test_work_claim_waits_for_matching_admission_and_is_private(rig, tmp_path, sockets):
    repo, project, _, _, editor = rig
    request_ids = asyncio.Queue()
    release_receipt = asyncio.Event()
    run_id = "run_" + uuid4().hex

    async def receive(_, __, body):
        _, payload = json.loads(body)["input"].split("\n", 1)
        await request_ids.put(json.loads(payload))
        await release_receipt.wait()
        return accepted(run_id)

    async with await start_http(receive) as server:
        settings = work_settings(tmp_path, sockets, origin(server))
        app = create_app(settings, repo)
        async with public_http(app) as public, private_http(sockets) as uds:
            _, frozen = annotation()
            scene_view = {k: v for k, v in frozen.items() if k not in {"strokes", "png_base64"}}
            created = await submit(
                public,
                pins_path(project) + "/thread",
                editor,
                message(
                    first=True,
                    annotation=frozen,
                    scene_view=scene_view,
                ),
            )
            assert created.status_code == 201, created.text
            event = await asyncio.wait_for(request_ids.get(), 3)
            path = work_path(event)
            thread = f"{pins_path(project)}/{event['pin_id']}/thread"
            worker = bearer(WORKER)
            body = {"run_id": run_id}
            try:
                premature = await uds.post(path + "/start", headers=worker, json=body)
                assert premature.status_code == 425
                assert premature.json() == {"detail": "admission_pending"}
                state = await public.get(thread, headers=editor)
                assert state.json()["pin"]["status"] == "not_in_progress"
                assert state.headers["etag"] == created.headers["etag"]
            finally:
                release_receipt.set()
            assert await wait_admission(repo, event["event_id"]) == run_id
            assert (await public.get(thread, headers=editor)).headers["etag"] == created.headers[
                "etag"
            ]
            for suffix in ("/start", "/reply"):
                assert (
                    await public.post(path + suffix, headers=worker, json=body)
                ).status_code == 404
                for headers in (
                    {},
                    bearer(READER),
                    bearer(HERMES_KEY),
                    editor,
                    [
                        ("authorization", worker["Authorization"]),
                        ("authorization", worker["Authorization"]),
                    ],
                ):
                    assert (
                        await uds.post(path + suffix, headers=headers, json=body)
                    ).status_code == 401
            assert (await uds.get(path.removesuffix("/work"), headers=worker)).status_code == 401
            assert (await public.get(thread, headers=worker)).status_code == 401
            wrong_run = {"run_id": "run_" + uuid4().hex}
            assert (
                await uds.post(path + "/start", headers=worker, json=wrong_run)
            ).status_code == 409
            bad = await uds.post(
                path + "/start", headers=worker, json=body | {"pin_id": event["pin_id"]}
            )
            assert bad.status_code == 422 and event["pin_id"] not in bad.text
            reply = body | {"kind": "result", "text": "Only after actually starting."}
            assert (await uds.post(path + "/reply", headers=worker, json=reply)).status_code == 409

            starts = await asyncio.gather(
                *(uds.post(path + "/start", headers=worker, json=body) for _ in range(2))
            )
            assert all(response.status_code == 200 for response in starts), [r.text for r in starts]
            result = starts[0].json()
            assert result == starts[1].json()
            assert starts[0].headers["cache-control"] == "private, no-store"
            assert result["state"] == "started"
            assert result["event"] == event | {
                "type": "comment.message.created",
                "version": 2,
                "has_annotation": True,
                "project_revision": int(created.headers["etag"].strip('"')),
            }
            assert result["message"]["id"] == created.json()["message"]["id"]
            assert result["message"]["text"] == PRIVATE_TEXT
            assert result["message"]["scene_view"] == scene_view
            assert result["history"] == []
            assert OWNER not in starts[0].text
            assert "/api/" not in starts[0].text and "png_base64" not in starts[0].text
            current = await public.get(thread, headers=editor)
            assert current.json()["pin"]["status"] == "in_progress"
            assert current.json()["messages"] == [created.json()["message"]]
            assert int(current.headers["etag"].strip('"')) == result["revision"]
            assert result["revision"] == int(created.headers["etag"].strip('"')) + 1


async def test_work_same_thread_clarification_followup_and_restart(rig, tmp_path, sockets):
    repo, project, _, _, editor = rig
    other_project = await repo.create(Project(name="Other thread, other project"))

    async def receive(*_):
        return accepted("run_" + uuid4().hex)

    async with await start_http(receive) as server:
        settings = work_settings(tmp_path, sockets, origin(server))
        worker = bearer(WORKER)
        app = create_app(settings, repo)
        async with (
            app.router.lifespan_context(app),
            client_for(app) as public,
            private_http(sockets) as uds,
        ):
            first = await submit(
                public, pins_path(project) + "/thread", editor, message(first=True)
            )
            other = await submit(
                public,
                pins_path(other_project) + "/thread",
                editor,
                message(
                    first=True,
                    text="not in the first thread",
                ),
            )
            assert first.status_code == other.status_code == 201
            first_msg = first.json()["message"]["id"]
            other_msg = other.json()["message"]["id"]
            rows = {r["message_id"]: r for r in await outbox(repo)}
            event, outside = rows[first_msg], rows[other_msg]
            run = await wait_admission(repo, event["event_id"])
            outside_run = await wait_admission(repo, outside["event_id"])
            path = work_path(event)
            thread = f"{pins_path(project)}/{event['pin_id']}/thread"
            other_thread = f"{pins_path(other_project)}/{outside['pin_id']}/thread"
            base = {"run_id": run}
            start = await uds.post(path + "/start", headers=worker, json=base)
            assert start.status_code == 200, start.text
            assert (
                await uds.post(work_path(outside) + "/start", headers=worker, json=base)
            ).status_code == 409
            clarification = {"kind": "clarification", "text": "Which camera angle?"}
            assert (
                await uds.post(
                    path + "/reply",
                    headers=worker,
                    json={
                        **clarification,
                        "run_id": outside_run,
                    },
                )
            ).status_code == 409
            reply = base | clarification
            pair = await asyncio.gather(
                *(uds.post(path + "/reply", headers=worker, json=reply) for _ in range(2))
            )
            assert all(r.status_code == 200 for r in pair), [r.text for r in pair]
            assert pair[0].json() == pair[1].json()
            receipt = pair[0].json()
            assert receipt["state"] == "settled" and receipt["kind"] == "clarification"
            assert receipt["revision"] == start.json()["revision"] + 1
            saved_message = receipt["message"]
            assert (
                saved_message["author_kind"] == "local_agent"
                and saved_message["is_solution"] is False
            )
            readback = await public.get(thread, headers=editor)
            assert readback.json()["messages"] == [first.json()["message"], saved_message]
            assert readback.json()["pin"]["status"] == "in_progress"
            assert (await public.get(other_thread, headers=editor)).json()["messages"] == [
                other.json()["message"]
            ]
            assert len(await outbox(repo)) == 2

        restarted = create_app(settings, repo)
        async with (
            restarted.router.lifespan_context(restarted),
            client_for(restarted) as public,
            private_http(sockets) as uds,
        ):
            settled = await uds.post(path + "/start", headers=worker, json=base)
            assert settled.status_code == 200 and settled.json() == receipt
            retried = await uds.post(path + "/reply", headers=worker, json=reply)
            assert retried.status_code == 200 and retried.json() == receipt
            conflict = await uds.post(
                path + "/reply", headers=worker, json=reply | {"kind": "result"}
            )
            assert conflict.status_code == 409
            follow = await submit(public, thread, editor, message(text="The one in my saved view."))
            assert follow.status_code == 201
            follow_id = follow.json()["message"]["id"]
            follow_event = next(r for r in await outbox(repo) if r["message_id"] == follow_id)
            follow_run = await wait_admission(repo, follow_event["event_id"])
            follow_path = work_path(follow_event)
            context = await uds.post(
                follow_path + "/start", headers=worker, json={"run_id": follow_run}
            )
            assert context.status_code == 200
            assert context.json()["message"]["id"] == follow_id
            assert [m["id"] for m in context.json()["history"]] == [first_msg, saved_message["id"]]
            answered = await uds.post(
                follow_path + "/reply",
                headers=worker,
                json={
                    "run_id": follow_run,
                    "kind": "result",
                    "text": "Thanks; I can describe that angle.",
                },
            )
            assert answered.status_code == 200 and answered.json()["kind"] == "result"
            after = await public.get(thread, headers=editor)
            assert after.json()["messages"][-1] == answered.json()["message"]
            assert after.json()["messages"][-1]["author_kind"] == "local_agent"
            assert len(await outbox(repo)) == 3


def test_work_configuration_requires_uds_and_separate_bearer(tmp_path, sockets):
    local = "http://127.0.0.1:1"
    for fields in ({"reader_socket": None}, {"work_secret": READER}, {"work_secret": "weak"}):
        with pytest.raises(ValidationError):
            work_settings(tmp_path, sockets, local, **fields)
    assert (
        work_settings(tmp_path, sockets, local).comment_events.work_secret.get_secret_value()
        == WORKER
    )


async def test_work_rejects_stale_deleted_and_wrong_origin(rig, tmp_path, sockets, monkeypatch):
    from camera_path.services import comment_events

    repo, project, _, _, editor = rig

    async def receive(*_):
        return accepted("run_" + uuid4().hex)

    async with await start_http(receive) as server:
        app = create_app(work_settings(tmp_path, sockets, origin(server)), repo)
        worker = bearer(WORKER)
        pins = pins_path(project)
        async with (
            app.router.lifespan_context(app),
            client_for(app) as public,
            private_http(sockets) as uds,
        ):
            saved = await submit(public, pins + "/thread", editor, message(first=True))
            assert saved.status_code == 201
            (row,) = await outbox(repo)
            run = await wait_admission(repo, row["event_id"])
            (row,) = await outbox(repo)
            path = work_path(row)
            pin = f"{pins}/{row['pin_id']}"
            thread = pin + "/thread"
            claim = {"run_id": run}
            reply = claim | {"kind": "result", "text": "A stale outcome."}
            start = await uds.post(path + "/start", headers=worker, json=claim)
            assert start.status_code == 200
            before = await public.get(thread, headers=editor)
            with monkeypatch.context() as patch:
                patch.setattr(
                    comment_events,
                    "now_ms",
                    lambda: row["created_at_ms"] + comment_events.MAX_EVENT_AGE_MS,
                )
                expired = await uds.post(path + "/reply", headers=worker, json=reply)
                assert expired.status_code == 404
            async with repo.session_factory.begin() as session:
                await session.execute(
                    text("UPDATE comment_event_outbox SET hermes_destination='other'")
                )
            denied = await uds.post(path + "/reply", headers=worker, json=reply)
            assert denied.status_code == 404
            async with repo.session_factory.begin() as session:
                await session.execute(
                    text("UPDATE comment_event_outbox SET hermes_destination=:old"),
                    {
                        "old": row["hermes_destination"],
                    },
                )
            after = await public.get(thread, headers=editor)
            assert after.headers["etag"] == before.headers["etag"] and after.json() == before.json()
            changed = await public.patch(
                pin,
                headers=editor | {"If-Match": before.headers["etag"]},
                json={
                    "text": "Edited after work started.",
                },
            )
            assert changed.status_code == 200, changed.text
            for operation, payload in (("start", claim), ("reply", reply)):
                stopped = await uds.post(f"{path}/{operation}", headers=worker, json=payload)
                assert stopped.status_code == 409 and stopped.json()["detail"] == "stale_event"
            removed = await public.delete(
                pin, headers=editor | {"If-Match": changed.headers["etag"]}
            )
            assert removed.status_code == 204
            assert (await uds.post(path + "/reply", headers=worker, json=reply)).status_code == 404
            assert await outbox(repo) == []


async def test_work_history_is_bounded_and_live_scene_requires_opt_in(rig, tmp_path, sockets):
    repo, project, _, _, editor = rig
    outside = await repo.create(Project(name="Outside the event"))
    manual = create_app(
        Settings(
            _env_file=None,
            auth_second_factor="off",
            jwt_secret=(settings_for(tmp_path).jwt_secret),
            library_directory=tmp_path / "library",
        ),
        repo,
    )
    paths = [f"/api/v1/projects/{target.id}/scene-objects" for target in (project, outside)]

    async def add_scene_object(client, path, name):
        tag = (await client.get(path)).headers["etag"]
        response = await client.post(
            path,
            headers=editor | {"If-Match": tag},
            json={
                "primitive": '{"type":"cube"}',
                "position": [2, 1, 0],
            },
        )
        assert response.status_code == 201, response.text
        obj_id = response.json()["id"]
        named = await client.patch(
            f"{path}/{obj_id}",
            headers=editor
            | {
                "If-Match": response.headers["etag"],
            },
            json={"name": name},
        )
        assert named.status_code == 200, named.text
        return obj_id

    async with client_for(manual) as public:
        target_id = await add_scene_object(public, paths[0], "Origin object")
        other_id = await add_scene_object(public, paths[1], "Cross-project object sentinel")
        thread_first = await submit(
            public,
            pins_path(project) + "/thread",
            editor,
            message(
                first=True,
                scene_object_id=target_id,
            ),
        )
        assert thread_first.status_code == 201
        pin_id = thread_first.json()["pin"]["id"]
        thread = f"{pins_path(project)}/{pin_id}/thread"
        for index in range(13):
            entry = await submit(public, thread, editor, message(text=f"{index:02} " + "x" * 1200))
            assert entry.status_code == 201
        assert not await outbox(repo)

    async def receive(*_):
        return accepted("run_" + uuid4().hex)

    async with await start_http(receive) as server:
        app = create_app(work_settings(tmp_path, sockets, origin(server)), repo)
        async with (
            app.router.lifespan_context(app),
            client_for(app) as public,
            private_http(sockets) as uds,
        ):
            saved = await submit(public, thread, editor, message(text="Describe this object."))
            assert saved.status_code == 201
            (row,) = await outbox(repo)
            run = await wait_admission(repo, row["event_id"])
            start = work_path(row) + "/start"
            worker = bearer(WORKER)
            body = {"run_id": run}
            claimed = await uds.post(start, headers=worker, json=body)
            assert claimed.status_code == 200, claimed.text
            context = claimed.json()
            assert "scene" not in context
            assert context["message"]["text"] == "Describe this object."
            assert context["history_truncated"] is True
            assert [item["text"][:2] for item in context["history"]] == [
                f"{i:02}" for i in range(1, 13)
            ]
            assert all(
                item["text_truncated"] and len(item["text"]) == 1000 for item in context["history"]
            )

            new_id = await add_scene_object(public, paths[0], "New live geometry")
            with_scene = await uds.post(start, headers=worker, json=body | {"include_scene": True})
            assert with_scene.status_code == 200, with_scene.text
            snapshot = with_scene.json()
            assert snapshot["revision"] > context["revision"]
            assert [item["id"] for item in snapshot["scene"]["objects"]] == [target_id, new_id]
            assert snapshot["scene"]["objects"][0]["position"] == [2.0, 1.0, 0.0]
            assert not snapshot["scene"]["truncated"]
            assert (
                other_id not in with_scene.text
                and "Cross-project object sentinel" not in with_scene.text
            )
            assert "library_asset_id" not in with_scene.text and "url" not in with_scene.text
