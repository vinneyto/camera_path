import asyncio
import json
import signal
import sqlite3
import sys
from contextlib import closing, suppress
from dataclasses import replace
from pathlib import Path
from uuid import uuid4

import aiosqlite
import pytest
import test_auth
from httpx import ASGITransport, AsyncClient
from sqlalchemy import event, select, text
from sqlalchemy.exc import DatabaseError, IntegrityError, OperationalError

from camera_path import hermes_comment_worker_setup
from camera_path.api import create_app
from camera_path.config import Settings
from camera_path.hermes_comment_worker_setup import HermesCommentWorkerSetup
from camera_path.persistence.comment_threads import CommentMessageRecord as Message
from camera_path.persistence.records import CommentPinRecord as Pin
from camera_path.persistence.records import SceneObjectRecord
from camera_path.services import comment_message_mutations
from camera_path.services.comment_scene_diffs import ReplaceCommentSceneDiff
from camera_path.services.hermes_comment_dispatch import HermesCommentDispatcher
from camera_path.services.hermes_comment_protocol import MAX_CONTEXT_BYTES, conversation_bytes
from camera_path.services.hermes_comment_work import QUERY_TOOL, HermesCommentWork
from camera_path.services.hermes_scene_query import MAX_QUERY_BYTES, ToolRejected, TurnStale
from camera_path.services.scene_transforms import normalize_quaternion

auth_app = test_auth.auth_app


def dispatcher_settings(tmp_path, **kwargs):
    runtime = tmp_path / "runtime"
    runtime.mkdir(exist_ok=True)
    return Settings(
        _env_file=None,
        database_url=f"sqlite+aiosqlite:///{tmp_path / 'auth.sqlite3'}",
        hermes_comment_enabled=True,
        hermes_comment_runtime_dir=runtime,
        **kwargs,
    )


def make_dispatcher(work, settings):
    return HermesCommentDispatcher(
        work,
        database_url=settings.database_url,
        timeout_seconds=settings.hermes_comment_timeout_seconds,
        worker=HermesCommentWorkerSetup(settings),
    )


@pytest.fixture
async def fixture(auth_app):
    app = auth_app
    notified = asyncio.Event()
    app.state.comment_threads.on_hermes_input_committed = notified.set
    work = HermesCommentWork(
        app.state.project_repository.session_factory, app.state.comment_event_hub
    )
    async with AsyncClient(
        transport=ASGITransport(app=app, raise_app_exceptions=False), base_url="http://test"
    ) as client:
        client.headers["Authorization"] = f"Bearer {await test_auth.sign_in(client)}"
        project = (await client.post("/api/v1/projects", json={"name": "Fixture"})).json()
        base = f"/api/v1/projects/{project['id']}"

        async def change(method, path, body):
            revision = (await client.get(base)).headers["etag"]
            return await client.request(
                method, base + path, json=body, headers={"If-Match": revision}
            )

        yield client, base, change, work, notified


def note():
    return {"client_message_id": str(uuid4()), "text": "Hide cube", "position": [0, 0, 0]}


async def proposal_turn(fixture):
    client, base, change, work, _ = fixture
    target = await change("POST", "/scene-objects", {"primitive": '{"type":"cube"}'})
    assert target.status_code == 201
    target_id = target.json()["id"]
    first = await change("POST", "/comment-pins/thread", note())
    assert first.status_code == 201
    bound = await work.claim_next()
    assert bound.message_id == first.json()["message"]["id"]
    path = f"/comment-pins/{bound.pin_id}/thread"
    args = {
        "summary": "Private model argument",
        "operations": [
            {"op": "update_model", "object_id": target_id, "changes": {"visible": False}}
        ],
    }
    return client, base, change, work, bound, path, args, target_id


async def inspect(work, bound, args, evidence=None):
    if evidence is None:
        evidence = work.scene_inspection(bound)
    page = await work.query_scene_objects(bound, evidence, args)
    evidence.remember(page)
    return evidence, page.result


async def inspect_target(work, bound, target):
    evidence, _ = await inspect(
        work,
        bound,
        {
            "ids": [target],
            "fields": ["kind", "position", "quaternion", "scale", "visible"],
        },
    )
    return evidence


async def test_selector_flat_rows_and_conjunctive_pagination(fixture):
    _, _, change, work, bound, _, _, original = await proposal_turn(fixture)

    async def place(name, parent=None):
        result = await change(
            "POST",
            "/scene-objects",
            {"parent_id": parent, "primitive": '{"type":"cube"}'},
        )
        assert result.status_code == 201
        object_id = result.json()["id"]
        renamed = await change("PATCH", f"/scene-objects/{object_id}", {"name": name})
        assert renamed.status_code == 200
        return object_id

    root = await place("BÜHNE")
    first = await place("Bühne_100%", root)
    second = await place("Bühne_100%", root)
    branch = await place("Different", root)
    grandchild = await place("bühne_100%", branch)
    evidence, roots = await inspect(work, bound, {"parent_id": None})
    assert {obj["id"] for obj in roots["objects"]} == {original, root}
    assert all(set(obj) == {"id", "name", "parent_id"} for obj in roots["objects"])
    assert not roots["has_more"] and roots["next_cursor"] is None
    _, all_rows = await inspect(work, bound, {}, evidence)
    assert len(all_rows["objects"]) == 6
    query = {
        "parent_id": root,
        "ids": [grandchild, first, second, branch],
        "name": "ÜHNE_100%",
        "fields": ["visible", "position"],
        "limit": 1,
    }
    _, page = await inspect(work, bound, query, evidence)
    cursor = page["next_cursor"]
    assert page["has_more"] and isinstance(cursor, str)
    assert page["objects"] == [
        {
            "id": min(first, second),
            "name": "Bühne_100%",
            "parent_id": root,
            "visible": True,
            "position": [0, 0, 0],
        }
    ]
    _, next_page = await inspect(
        work,
        bound,
        {
            **query,
            "name": "ühne_100%",
            "ids": query["ids"][::-1],
            "fields": query["fields"][::-1],
            "cursor": cursor,
        },
        evidence,
    )
    assert [obj["id"] for obj in next_page["objects"]] == [max(first, second)]
    assert not next_page["has_more"] and next_page["next_cursor"] is None
    with pytest.raises(ToolRejected, match="cursor"):
        await inspect(work, bound, {**query, "limit": 2, "cursor": cursor}, evidence)


async def test_selector_rejects_bad_inputs_and_stale_or_cross_turn_cursor(fixture):
    client, _, change, work, bound, _, _, target = await proposal_turn(fixture)
    assert (
        await change("POST", "/scene-objects", {"primitive": '{"type":"cube"}'})
    ).status_code == 201
    evidence, page = await inspect(work, bound, {"limit": 1})
    cursor = page["next_cursor"]
    assert page["has_more"] and cursor
    other_turn = await change("POST", "/comment-pins/thread", note())
    neighbor = await work.claim_next()
    assert neighbor.message_id == other_turn.json()["message"]["id"]
    with pytest.raises(ToolRejected, match="belongs to another turn"):
        await inspect(work, neighbor, {"limit": 1, "cursor": cursor}, evidence)
    with pytest.raises(ToolRejected, match="cursor"):
        await inspect(work, neighbor, {"limit": 1, "cursor": cursor})
    with pytest.raises(ToolRejected, match="stale.*cursor"):
        await inspect(work, bound, {"limit": 1, "cursor": cursor}, evidence)

    for bad in (
        {"project_id": bound.project_id},
        {"parent_id": ""},
        {"name": " "},
        {"name": None},
        {"ids": []},
        {"ids": [""]},
        {"ids": [target] * 51},
        {"ids": None},
        {"fields": None},
        {"fields": ["primitive"]},
        {"fields": ["download_url"]},
        {"fields": ["children"]},
        {"limit": 0},
        {"limit": 51},
        {"limit": True},
        {"limit": "1"},
        {"cursor": None},
    ):
        with pytest.raises(ToolRejected, match="Invalid scene query arguments"):
            await inspect(work, bound, bad, evidence)

    foreign = (await client.post("/api/v1/projects", json={"name": "Foreign"})).json()
    foreign_url = f"/api/v1/projects/{foreign['id']}"
    foreign_placement = await client.post(
        foreign_url + "/scene-objects",
        json={"primitive": '{"type":"cube"}'},
        headers={"If-Match": (await client.get(foreign_url)).headers["etag"]},
    )
    assert foreign_placement.status_code == 201
    for rejected_id in (str(uuid4()), foreign_placement.json()["id"]):
        with pytest.raises(ToolRejected, match="not in the authorized scene"):
            await inspect(work, bound, {"ids": [target, rejected_id], "limit": 1}, evidence)
        invocation = await work.begin_tool(bound, "create_proposal")
        with pytest.raises(ToolRejected, match="not returned"):
            await work.publish(
                bound,
                invocation,
                evidence,
                {
                    "summary": "Change",
                    "operations": [
                        {
                            "op": "update_model",
                            "object_id": rejected_id,
                            "changes": {"visible": False},
                        }
                    ],
                },
            )


@pytest.mark.parametrize("parent_scope", ["foreign", "missing"])
async def test_selector_requires_a_saved_parent_in_the_bound_scene(fixture, parent_scope):
    client, _, change, work, bound, _, _, root = await proposal_turn(fixture)
    child = await change(
        "POST", "/scene-objects", {"parent_id": root, "primitive": '{"type":"cube"}'}
    )
    assert child.status_code == 201
    child_id = child.json()["id"]
    evidence, roots = await inspect(work, bound, {"parent_id": None})
    assert [row["id"] for row in roots["objects"]] == [root]
    _, unrestricted = await inspect(work, bound, {}, evidence)
    assert {row["id"] for row in unrestricted["objects"]} == {root, child_id}
    _, children = await inspect(work, bound, {"parent_id": root}, evidence)
    assert [row["id"] for row in children["objects"]] == [child_id]
    _, empty = await inspect(work, bound, {"parent_id": child_id}, evidence)
    assert empty == {"objects": [], "has_more": False, "next_cursor": None}

    parent_id = str(uuid4())
    if parent_scope == "foreign":
        foreign = await client.post("/api/v1/projects", json={"name": "Foreign"})
        assert foreign.status_code == 201
        foreign_url = f"/api/v1/projects/{foreign.json()['id']}"
        parent = await client.post(
            foreign_url + "/scene-objects",
            json={"primitive": '{"type":"cube"}'},
            headers={"If-Match": (await client.get(foreign_url)).headers["etag"]},
        )
        assert parent.status_code == 201
        parent_id = parent.json()["id"]
    with pytest.raises(
        ToolRejected, match="^One or more requested IDs are not in the authorized scene$"
    ):
        await inspect(work, bound, {"parent_id": parent_id}, evidence)


async def test_selector_byte_budget_returns_more_without_authorizing_lookahead(fixture):
    _, _, change, work, bound, _, _, _ = await proposal_turn(fixture)
    ids = set()
    for _ in range(5):
        created = await change("POST", "/scene-objects", {"primitive": '{"type":"cube"}'})
        object_id = created.json()["id"]
        assert (
            await change("PATCH", f"/scene-objects/{object_id}", {"name": "🎥" * 200})
        ).status_code == 200
        ids.add(object_id)
    evidence = work.scene_inspection(bound)
    query = {"ids": sorted(ids), "limit": 50, "fields": ["visible"]}
    page = await work.query_scene_objects(bound, evidence, query)
    assert len(page.encoded) <= MAX_QUERY_BYTES
    assert page.result["has_more"]
    returned = {row["id"] for row in page.result["objects"]}
    assert not evidence.placements  # A snapshot not sent to the peer is not evidence.
    evidence.remember(page)
    assert evidence.placements.keys() == returned < ids
    _, last = await inspect(work, bound, {**query, "cursor": page.result["next_cursor"]}, evidence)
    assert not last["has_more"] and last["next_cursor"] is None
    assert {row["id"] for row in last["objects"]} == ids - returned
    assert evidence.placements.keys() == ids


async def test_dispatcher_combines_two_selective_reads_and_ignores_unrelated_edit(
    fixture, tmp_path
):
    client, base, change, work, bound, path, _, first_id = await proposal_turn(fixture)

    async def place():
        created = await change("POST", "/scene-objects", {"primitive": '{"type":"cube"}'})
        assert created.status_code == 201
        return created.json()["id"]

    second_id, unrelated_id = await place(), await place()
    operations = [
        {"op": "update_model", "object_id": first_id, "changes": {"visible": False}},
        {"op": "update_model", "object_id": second_id, "changes": {"position": [3, 0, 0]}},
    ]
    channels = [
        {"tool": QUERY_TOOL, "args": {"ids": [first_id], "fields": ["visible"]}},
        {"tool": QUERY_TOOL, "args": {"ids": [second_id], "fields": ["position"]}},
        {"tool": QUERY_TOOL, "args": {"ids": [str(uuid4())], "fields": ["visible"]}},
        {"tool": "create_proposal", "args": {"operations": operations, "summary": "Change two"}},
        {"done": "Ready for review"},
    ]
    responses = []
    before_publication = None
    scene_path = base + "/scene-objects"

    class Peer:
        def write(self, payload):
            responses.append(json.loads(payload))

        async def drain(self):
            nonlocal before_publication
            if len(responses) == 3:
                response = await change(
                    "PATCH", f"/scene-objects/{unrelated_id}", {"position": [7, 0, 0]}
                )
                assert response.status_code == 200
                before_publication = await client.get(scene_path)

    reader = asyncio.StreamReader()
    for frame in channels:
        reader.feed_data((json.dumps(frame) + "\n").encode())
    dispatcher = make_dispatcher(work, dispatcher_settings(tmp_path))
    assert await dispatcher.serve(bound, reader, Peer()) == "Ready for review"
    _, first, second, rejected, proposal = responses
    for response, object_id, field in (
        (first, first_id, "visible"),
        (second, second_id, "position"),
    ):
        assert set(response) == {"ok", "result"} and response["ok"]
        assert set(response["result"]) == {"objects", "has_more", "next_cursor"}
        (row,) = response["result"]["objects"]
        assert set(row) == {"id", "name", "parent_id", field} and row["id"] == object_id
    assert not rejected["ok"] and proposal["ok"]
    version_id = proposal["result"]["version_id"]
    review = (await client.get(base + path + f"/scene-proposals/{version_id}")).json()["version"]
    assert review["operations"] == operations and review["state"] == "pending"
    afterward = await client.get(scene_path)
    assert afterward.content == before_publication.content
    assert afterward.headers["etag"] == before_publication.headers["etag"]


async def test_base_only_read_cannot_refresh_a_stale_transform(fixture):
    _, _, change, work, bound, _, args, target = await proposal_turn(fixture)
    args["operations"][0]["changes"] = {"position": [5, 0, 0], "visible": False}
    evidence, _ = await inspect(work, bound, {"ids": [target]})
    attempt = await work.begin_tool(bound, "create_proposal")
    with pytest.raises(ToolRejected, match="required placement fields"):
        await work.publish(bound, attempt, evidence, args)
    await work.finish_tool(bound, attempt, success=False)
    await inspect(work, bound, {"ids": [target], "fields": ["position"]}, evidence)
    assert (
        await change("PATCH", f"/scene-objects/{target}", {"position": [1, 0, 0]})
    ).status_code == 200
    await inspect(work, bound, {"ids": [target], "fields": ["visible"]}, evidence)
    await inspect(work, bound, {"ids": [target]}, evidence)
    attempt = await work.begin_tool(bound, "create_proposal")
    with pytest.raises(TurnStale, match="queried placement field changed"):
        await work.publish(bound, attempt, evidence, args)
    await work.finish_tool(bound, attempt, success=False)
    await inspect(work, bound, {"ids": [target], "fields": ["position"]}, evidence)
    attempt = await work.begin_tool(bound, "create_proposal")
    assert (await work.publish(bound, attempt, evidence, args))["version_id"] == attempt


@pytest.mark.parametrize(
    "relation", ["ancestor", "descendant", "sibling", "unread-ancestor", "replaced-ancestor"]
)
async def test_later_target_query_cannot_refresh_an_earlier_dependency_read(fixture, relation):
    client, base, change, work, bound, path, args, target = await proposal_turn(fixture)
    args["operations"][0]["changes"] = {"position": [5, 0, 0]}

    async def place(parent_id=None):
        created = await change(
            "POST", "/scene-objects", {"parent_id": parent_id, "primitive": '{"type":"cube"}'}
        )
        assert created.status_code == 201
        return created.json()["id"]

    parent = await place()
    assert (
        await change("PATCH", f"/scene-objects/{target}", {"parent_id": parent})
    ).status_code == 200
    dependency = parent
    if relation == "descendant":
        dependency = await place(target)
    elif relation == "sibling":
        dependency = await place(parent)
    detail = {"ids": [dependency], "fields": ["position"]}
    evidence = work.scene_inspection(bound)
    if relation != "unread-ancestor":
        _, before = await inspect(work, bound, detail, evidence)
        assert before["objects"][0]["position"] == [0, 0, 0]
    if relation == "replaced-ancestor":
        # Isolate a saved lifetime change with identical ID, fields and links.
        async with work.sessions.begin() as session:
            row = await session.get(SceneObjectRecord, dependency)
            row.incarnation = uuid4().hex
    else:
        edited = await change("PATCH", f"/scene-objects/{dependency}", {"position": [3, 0, 0]})
        assert edited.status_code == 200 and edited.json()["position"] == [3, 0, 0]
    _, child = await inspect(work, bound, {"ids": [target], "fields": ["position"]}, evidence)
    assert child["objects"][0]["parent_id"] == parent
    assert child["objects"][0]["position"] == [0, 0, 0]
    scene_path = base + "/scene-objects"
    versions_path = base + path + "/scene-proposals"
    baseline = await client.get(scene_path)

    if relation not in {"sibling", "unread-ancestor"}:
        for reread in (None, {"ids": [dependency]}, {"ids": [dependency], "fields": ["visible"]}):
            if reread is not None:
                await inspect(work, bound, reread, evidence)
            attempt = await work.begin_tool(bound, "create_proposal")
            with pytest.raises(TurnStale, match="queried placement"):
                await work.publish(bound, attempt, evidence, args)
            await work.finish_tool(bound, attempt, success=False)
            assert (await client.get(versions_path)).json()["versions"] == []
        _, refreshed = await inspect(work, bound, detail, evidence)
        assert refreshed["objects"][0]["position"] == (
            [0, 0, 0] if relation == "replaced-ancestor" else [3, 0, 0]
        )

    attempt = await work.begin_tool(bound, "create_proposal")
    assert (await work.publish(bound, attempt, evidence, args))["version_id"] == attempt
    version = (await client.get(versions_path + f"/{attempt}")).json()["version"]
    assert version["state"] == "pending" and version["operations"] == args["operations"]
    after = await client.get(scene_path)
    assert (after.content, after.headers["etag"]) == (baseline.content, baseline.headers["etag"])


@pytest.mark.parametrize("relation", ["ancestor", "new-descendant"])
async def test_scoped_inspection_keeps_related_placement_guards(fixture, relation):
    _, _, change, work, bound, _, args, target = await proposal_turn(fixture)
    if relation == "ancestor":
        ancestor = await change("POST", "/scene-objects", {"primitive": '{"type":"cube"}'})
        other_id = ancestor.json()["id"]
        assert (
            await change("PATCH", f"/scene-objects/{target}", {"parent_id": other_id})
        ).status_code == 200
    evidence, _ = await inspect(work, bound, {"ids": [target], "fields": ["visible"]})
    if relation == "ancestor":
        updated = await change("PATCH", f"/scene-objects/{other_id}", {"position": [3, 0, 0]})
        assert updated.status_code == 200
    else:
        assert (
            await change(
                "POST",
                "/scene-objects",
                {
                    "parent_id": target,
                    "primitive": '{"type":"cube"}',
                },
            )
        ).status_code == 201
    attempt = await work.begin_tool(bound, "create_proposal")
    with pytest.raises(TurnStale, match="dependency changed"):
        await work.publish(bound, attempt, evidence, args)


@pytest.mark.parametrize(
    ("short_notes", "more_proposals", "keep_original"),
    [(10, 0, True), (11, 0, False), (4, 4, False)],
    ids=["exactly-fits", "dialogue-limit", "proposal-limit"],
)
async def test_conversation_ipc_limits_keep_complete_groups(
    fixture, tmp_path, short_notes, more_proposals, keep_original
):
    _, _, change, work, bound, path, args, target = await proposal_turn(fixture)

    async def publish(turn):
        evidence = await inspect_target(work, turn, target)
        marker = await work.begin_tool(turn, "create_proposal")
        return {
            **await work.publish(turn, marker, evidence, args),
            "operations": args["operations"],
        }

    async def submit(message):
        result = await change("POST", path, {"text": message, "client_message_id": str(uuid4())})
        assert result.status_code == 201
        return result.json()["message"]["id"]

    original = await publish(bound)
    notes = [f"Short note {i}" for i in range(short_notes)]
    first = await submit(notes[0])  # Type-ahead: the reply is appended after this newer note.
    await work.finish(bound, "Answer to original request")
    proposals = []
    for index, message in enumerate(notes):
        message_id = await submit(message) if index else first
        turn = await work.claim_next()
        assert turn.message_id == message_id
        if index < more_proposals:
            proposals.append(await publish(turn))
        await work.finish(turn, None)

    latest = "Follow-up 🎥"
    message_id = await submit(latest)
    current = await work.claim_next()
    assert current.message_id == message_id
    await submit("Not yet visible")
    neighbor = await change("POST", "/comment-pins/thread", {**note(), "text": "Other pin"})
    assert neighbor.status_code == 201

    sent = []

    class Peer:
        def write(self, payload):
            sent.append(payload)

        async def drain(self):
            pass

    reader = asyncio.StreamReader()
    reader.feed_data(b'{"done":"Got it"}\n')
    dispatcher = make_dispatcher(work, dispatcher_settings(tmp_path))
    assert await dispatcher.serve(current, reader, Peer()) == "Got it"
    (outbound,) = sent
    assert len(outbound) < MAX_CONTEXT_BYTES  # Only source counts can trim this frame.
    prior = [{"text": value, "author_kind": "human"} for value in notes]
    if keep_original:
        prior[:0] = [
            {"text": "Hide cube", "author_kind": "human"},
            {"text": "Answer to original request", "author_kind": "local_agent"},
        ]
        proposals.insert(0, original)
    assert outbound == conversation_bytes(
        {
            "message": latest,
            "prior_messages": prior,
            "pin_placement_hint": None,
            "prior_proposals": proposals,
        }
    )


async def test_dispatcher_spawns_without_provider_configuration(fixture, tmp_path):
    client, base, _, work, bound, path, _, target = await proposal_turn(fixture)
    original_scene = (await client.get(base + "/scene-objects")).json()
    assert [item["id"] for item in original_scene] == [target]

    class Worker:
        def protect_database(self, database):
            assert database == tmp_path / "unused.sqlite3"

        def prepare(self, folder, fd, lifetime, deadline):
            assert folder.is_dir() and deadline > 0
            # No provider configuration: the dispatcher only owns the process and IPC.
            script = """
import json, os, socket, sys
os.fstat(int(sys.argv[2]))  # Inherited owner lifetime FD, separate from the socket.
with socket.socket(fileno=int(sys.argv[1])) as peer, peer.makefile('rwb') as stream:
    assert json.loads(stream.readline()) == {'conversation': {
        'message': 'Hide cube', 'prior_messages': [], 'pin_placement_hint': None,
        'prior_proposals': [],
    }}
    stream.write(b'{"done":"Does the cube need to stay visible?"}\\n')
    stream.flush()
"""
            return (sys.executable, "-IB", "-c", script, str(fd), str(lifetime)), {}

    dispatcher = HermesCommentDispatcher(
        work,
        database_url=f"sqlite+aiosqlite:///{tmp_path / 'unused.sqlite3'}",
        timeout_seconds=5,
        worker=Worker(),
    )
    reply = await dispatcher.run_worker(bound)
    assert reply == "Does the cube need to stay visible?"
    await work.finish(bound, reply)
    thread = (await client.get(base + path)).json()
    assert [item["text"] for item in thread["messages"]] == ["Hide cube", reply]
    assert thread["messages"][-1]["author_kind"] == "local_agent"
    assert (await client.get(base + path + "/scene-proposals")).json()["versions"] == []
    assert (await client.get(base + "/scene-objects")).json() == original_scene


@pytest.mark.parametrize("drift", ["owner", "manual", "canonical"])
async def test_proposal_rejects_stale_turn_or_basis(fixture, drift):
    client, base, change, work, bound, path, args, target = await proposal_turn(fixture)
    snapshot = await inspect_target(work, bound, target)
    attempt = await work.begin_tool(bound, "create_proposal")
    if drift == "owner":
        message = path + f"/messages/{bound.message_id}"
        assert (await change("PATCH", message, {"text": "Change and restore"})).status_code == 200
        assert (await change("PATCH", message, {"text": "Hide cube"})).status_code == 200
    elif drift == "manual":
        draft = await client.put(
            base + path + "/scene-diff", json={"revision": 0, "operations": args["operations"]}
        )
        assert draft.status_code == 200 and draft.json()["revision"] == 1
        await inspect(work, bound, {"ids": [target], "fields": ["visible"]}, snapshot)
    else:
        assert (
            await change("PATCH", f"/scene-objects/{target}", {"position": [1, 0, 0]})
        ).status_code == 200
        await inspect(
            work, bound, {"ids": [target]}, snapshot
        )  # Discovery is not a detail refresh.
    original = (await client.get(base + "/scene-objects")).json()
    with pytest.raises(TurnStale):
        await work.publish(bound, attempt, snapshot, args)
    await work.finish_tool(bound, attempt, success=False)
    await work.finish(bound, None)
    assert (await client.get(base + path + "/scene-proposals")).json()["versions"] == []
    assert (await client.get(base + "/scene-objects")).json() == original
    assert (await client.get(base + path)).json()["messages"][-1]["tool_activity"][
        "state"
    ] == "failed"
    if drift == "manual":
        assert (await client.get(base + path + "/scene-diff")).json() == draft.json()


async def test_proposal_lost_commit_ack_readback_and_competing_writes(fixture, monkeypatch):
    client, base, change, work, bound, path, args, target = await proposal_turn(fixture)
    snapshot = await inspect_target(work, bound, target)
    attempt = await work.begin_tool(bound, "create_proposal")
    rival = await work.begin_tool(bound, "create_proposal")
    entered, release = asyncio.Event(), asyncio.Event()
    commit = aiosqlite.Connection.commit
    commits = 0

    async def drop_ack(connection):
        nonlocal commits
        if not entered.is_set():
            entered.set()
            await release.wait()
            await commit(connection)
            commits += 1
            raise sqlite3.OperationalError("fixture: lost commit acknowledgement")
        await commit(connection)

    monkeypatch.setattr(aiosqlite.Connection, "commit", drop_ack)
    with work.events.subscribe(bound.project_id) as events:
        task = asyncio.create_task(work.publish(bound, attempt, snapshot, args))
        try:
            await asyncio.wait_for(entered.wait(), 3)
            assert (await client.get(base + path + "/scene-proposals")).json()["versions"] == []
            activity = (await client.get(base + path)).json()["messages"][-2]["tool_activity"]
            assert activity["state"] == "started" and activity["proposal_version_id"] is None
            with pytest.raises(TimeoutError):
                await asyncio.wait_for(events.receive(), 0.02)
            competitor = asyncio.create_task(work.publish(bound, rival, snapshot, args))
        finally:
            release.set()
        assert (await task)["version_id"] == attempt and commits == 1
        with pytest.raises(TurnStale, match="proposal changed"):
            await competitor
        assert (await asyncio.wait_for(events.receive(), 1)).message_id == attempt
        assert (await work.publish(bound, attempt, snapshot, args))["version_id"] == attempt
        with pytest.raises(ToolRejected, match="confirm the exact"):
            await work.publish(
                bound,
                attempt,
                snapshot,
                {
                    **args,
                    "operations": [
                        {"op": "delete_model", "object_id": target},
                    ],
                },
            )
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(events.receive(), 0.02)
    await work.finish(bound, None)  # Settles only the interrupted competitor.
    (saved,) = (await client.get(base + path + "/scene-proposals")).json()["versions"]
    assert saved["version_id"] == attempt and saved["operations"] == args["operations"]
    activities = (await client.get(base + path)).json()["messages"][1:]
    assert [entry["tool_activity"]["state"] for entry in activities] == ["succeeded", "failed"]
    assert (
        await change("PATCH", path + f"/messages/{attempt}", {"text": "Forged"})
    ).status_code == 409
    assert (await change("DELETE", path + f"/messages/{attempt}", None)).status_code == 409
    assert "Private model argument" not in str(activities)


async def test_exact_apply_conflicts_when_same_placement_id_is_recreated(fixture):
    client, base, change, work, bound, path, args, target = await proposal_turn(fixture)
    before = (await client.get(base + "/scene-objects")).json()
    snapshot = await inspect_target(work, bound, target)
    attempt = await work.begin_tool(bound, "create_proposal")
    await work.publish(bound, attempt, snapshot, args)
    await work.finish(bound, None)
    exact = base + path + f"/scene-proposals/{attempt}"
    review = (await client.get(exact)).json()["version"]
    assert review["state"] == "pending"
    assert (await change("DELETE", f"/scene-objects/{target}", None)).status_code == 204
    draft = await client.put(
        base + path + "/scene-diff",
        json={
            "revision": 0,
            "operations": [
                {
                    "op": "create_model",
                    "object_id": target,
                    "data": {
                        "name": before[0]["name"],
                        "primitive": json.loads(before[0]["primitive"]),
                    },
                },
            ],
        },
    )
    assert draft.status_code == 200
    assert (await change("POST", path + "/scene-diff/apply", {"revision": 1})).status_code == 200
    assert (await client.get(base + "/scene-objects")).json() == before
    rejected = await client.post(exact + "/apply", json={"review_token": review["review_token"]})
    assert rejected.status_code == 409
    assert (await client.get(exact)).json()["version"]["state"] == "conflict"
    assert (await client.get(base + "/scene-objects")).json() == before


@pytest.mark.parametrize("quaternion", [(1, 1, 2, 7), (-0.0, 1, 2, 7)])
async def test_proposal_quaternion_is_normalized_once_and_applied_exactly(
    fixture, auth_app, monkeypatch, quaternion
):
    client, base, change, work, bound, path, args, target = await proposal_turn(fixture)
    before = (await client.get(base + "/scene-objects")).json()
    snapshot = await inspect_target(work, bound, target)
    attempt = await work.begin_tool(bound, "create_proposal")
    args["operations"][0]["changes"] = {"quaternion": quaternion}
    expected = json.dumps(normalize_quaternion(quaternion))
    await work.publish(bound, attempt, snapshot, args)
    await work.finish(bound, None)
    follow = await change("POST", path, {"text": "Follow-up", "client_message_id": str(uuid4())})
    assert follow.status_code == 201
    current = await work.claim_next()
    (prior,) = (await work.read_conversation(current))["prior_proposals"]
    assert prior["version_id"] == attempt
    assert json.dumps(prior["operations"][0]["changes"]["quaternion"]) == expected

    list_path = base + path + "/scene-proposals"
    exact = list_path + f"/{attempt}"
    version = (await client.get(exact)).json()["version"]
    (listed,) = (await client.get(list_path)).json()["versions"]
    assert json.dumps(version["operations"][0]["changes"]["quaternion"]) == expected
    assert json.dumps(listed["operations"]) == json.dumps(version["operations"])
    assert (await client.get(base + "/scene-objects")).json() == before

    executor = auth_app.state.comment_proposal_versions.executor
    execute = executor.execute
    seen = []

    async def observe(session, project_id, op):
        seen.append(json.dumps(op.changes["quaternion"]))
        return await execute(session, project_id, op)

    monkeypatch.setattr(executor, "execute", observe)
    review = {"review_token": version["review_token"]}
    applied = await client.post(exact + "/apply", json=review)
    assert applied.status_code == 200 and applied.json()["version_id"] == attempt
    retry = await client.post(exact + "/apply", json=review)
    assert retry.json() == applied.json()
    assert seen == [expected]
    saved = (await client.get(exact)).json()["version"]
    assert json.dumps(saved["operations"]) == json.dumps(version["operations"])
    # Read the saved components independently of the ordinary scene DTO, which
    # normalizes for presentation. SQLite REAL columns don't encode negative zero.
    async with work.sessions() as session:
        row = await session.get(SceneObjectRecord, target)
        canonical = tuple(getattr(row, f"quaternion_{axis}") for axis in "xyzw")
    assert json.dumps(canonical) == expected.replace("-0.0", "0.0")
    scene = (await client.get(base + "/scene-objects")).json()
    assert json.dumps(scene[0]["quaternion"]) == json.dumps(normalize_quaternion(canonical))


async def test_proposal_replay_distinguishes_signed_zero(fixture):
    client, base, _, work, bound, path, args, target = await proposal_turn(fixture)
    snapshot = await inspect_target(work, bound, target)
    attempt = await work.begin_tool(bound, "create_proposal")
    changes = {"quaternion": [-0.0, 1, 2, 7], "position": [0, -0.0, 0]}
    args["operations"][0]["changes"] = changes
    saved = await work.publish(bound, attempt, snapshot, args)
    assert await work.publish(bound, attempt, snapshot, args) == saved
    with work.events.subscribe(bound.project_id) as subscriber:
        for field in ("quaternion", "position"):
            original = changes[field]
            changes[field] = [abs(x) for x in original]
            try:
                with pytest.raises(ToolRejected, match="confirm the exact"):
                    await work.publish(bound, attempt, snapshot, args)
            finally:
                changes[field] = original
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(subscriber.receive(), 0.02)
    exact = base + path + f"/scene-proposals/{attempt}"
    version = (await client.get(exact)).json()["version"]
    actual = version["operations"][0]["changes"]
    assert json.dumps(actual["quaternion"]) == json.dumps(
        normalize_quaternion(changes["quaternion"])
    )
    assert json.dumps(actual["position"]) == "[0.0, -0.0, 0.0]"


async def test_runtime_cannot_load_an_ignored_checkout_dotenv(tmp_path):
    runtime = tmp_path / "hermes"
    runtime.mkdir()
    (runtime / ".env").touch()
    integration = Path(__file__).resolve().parents[2] / "integrations/hermes-comment-agent"
    settings = Settings(
        _env_file=None,
        database_url=f"sqlite+aiosqlite:///{tmp_path / 'jobs.sqlite3'}",
        hermes_comment_runtime_dir=runtime,
        hermes_comment_integration_dir=integration,
    )
    with pytest.raises(ValueError, match=r"cannot contain a \.env"):
        await HermesCommentWorkerSetup(settings).verify_runtime()
    process = await asyncio.create_subprocess_exec(
        sys.executable,
        "-IB",
        str(integration / "launch.py"),
        str(runtime),
        stderr=asyncio.subprocess.PIPE,
    )
    _, stderr = await process.communicate()
    assert process.returncode == 1 and b"cannot contain a .env" in stderr


async def test_runtime_git_probe_timeout_reaps_its_subprocess(tmp_path, monkeypatch):
    setup = HermesCommentWorkerSetup(dispatcher_settings(tmp_path))
    spawn = asyncio.create_subprocess_exec
    started = []

    async def hold_git(_git, *_args, **kwargs):
        process = await spawn(sys.executable, "-c", "import time; time.sleep(60)", **kwargs)
        started.append(process)
        return process

    monkeypatch.setattr(hermes_comment_worker_setup, "STARTUP_GIT_TIMEOUT", 0.1)
    monkeypatch.setattr(asyncio, "create_subprocess_exec", hold_git)
    with pytest.raises(TimeoutError):
        await setup._git("rev-parse", "HEAD")
    (child,) = started
    assert child.returncode == -signal.SIGKILL


def test_worker_setup_forwards_only_fresh_job_state_and_explicit_provider_inputs(
    tmp_path, monkeypatch
):
    inputs = {
        "CAMERA_PATH_HERMES_COMMENT_BASE_URL": "http://127.0.0.1:8081/v1",
        "CAMERA_PATH_HERMES_COMMENT_MODEL": "explicit-fixture",
        "CAMERA_PATH_HERMES_COMMENT_API_KEY": "disposable-worker-key",
    }
    for name in (*inputs, "OPENAI_API_KEY", "CAMERA_PATH_JWT_SECRET", "HTTPS_PROXY", "HERMES_HOME"):
        monkeypatch.setenv(name, inputs.get(name, "ambient-must-stay-out"))
    setup = HermesCommentWorkerSetup(dispatcher_settings(tmp_path))
    job = tmp_path / "job"
    argv, env = setup.prepare(job, 4, 5, 6)
    assert env == {
        **inputs,
        "PATH": hermes_comment_worker_setup.os.defpath,
        "LANG": "C.UTF-8",
        "HOME": str(job),
        "TMPDIR": str(job),
        "HERMES_HOME": str(job / "home"),
        "HERMES_INSTALL_STATE_DIR": str(job / "install"),
        "HERMES_DISABLE_LAZY_INSTALLS": "1",
    }
    assert all(value not in " ".join(argv) for value in inputs.values())


async def test_input_admission_is_atomic_and_wakes_only_after_commit(fixture):
    client, base, change, work, notified = fixture
    async with work.sessions.begin() as session:
        await session.execute(
            text("""CREATE TRIGGER reject_input BEFORE INSERT ON comment_messages
            WHEN NEW.hermes_pending = 1 BEGIN SELECT RAISE(ABORT, 'fixture failure'); END""")
        )
    body = note()
    previous = await client.get(base)
    assert (await change("POST", "/comment-pins/thread", body)).status_code == 500
    assert not notified.is_set()
    assert (await client.get(base)).headers["etag"] == previous.headers["etag"]
    assert (await client.get(base + "/comment-pins")).json() == []
    assert await work.claim_next() is None
    async with work.sessions.begin() as session:
        await session.execute(text("DROP TRIGGER reject_input"))
    response = await change("POST", "/comment-pins/thread", body)
    assert response.status_code == 201 and notified.is_set()
    bound = await work.claim_next()
    assert bound.message_id == response.json()["message"]["id"]


@pytest.mark.parametrize("fail_commit", [False, True])
async def test_cancelled_http_submission_joins_commit_and_publishes_once(
    fixture, monkeypatch, fail_commit
):
    client, base, _, work, notified = fixture
    body = note()
    path = base + "/comment-pins/thread"
    headers = {"If-Match": (await client.get(base)).headers["etag"]}
    entered, release, completed = asyncio.Event(), asyncio.Event(), asyncio.Event()
    commit = aiosqlite.Connection.commit

    async def hold_commit(connection):
        if not entered.is_set():
            entered.set()
            await release.wait()
            try:
                if fail_commit:
                    raise sqlite3.OperationalError("fixture commit failure")
                await commit(connection)
            finally:
                completed.set()
        else:
            await commit(connection)

    monkeypatch.setattr(aiosqlite.Connection, "commit", hold_commit)
    with work.events.subscribe(base.rsplit("/", 1)[-1]) as subscriber:
        request = asyncio.create_task(client.post(path, headers=headers, json=body))
        try:
            await asyncio.wait_for(entered.wait(), 2)
            assert not notified.is_set()
            request.cancel()
            await asyncio.sleep(0)
            request.cancel()
            await asyncio.sleep(0)
            joined = not request.done()
        finally:
            release.set()
            with pytest.raises(asyncio.CancelledError):
                await request
        await asyncio.wait_for(completed.wait(), 2)

        pins = (await client.get(base + "/comment-pins")).json()
        pending, owners = await intake(work.sessions)
        assert owners == []
        if fail_commit:
            assert pins == [] and pending == [] and not notified.is_set()
            assert (await client.get(base)).headers["etag"] == headers["If-Match"]
        else:
            (message_id,) = pending
            assert [pin["id"] for pin in pins] == [message_id]
            assert notified.is_set()
            events = [await asyncio.wait_for(subscriber.receive(), 1) for _ in range(2)]
            assert [event.entity for event in events] == ["comment", "message"]
            assert events[-1].message_id == message_id
            notified.clear()
            replay = await client.post(path, headers=headers, json=body)
            assert replay.status_code == 201 and replay.json()["message"]["id"] == message_id
            assert notified.is_set()  # A still eligible receipt can wake, but cannot add input.
            assert (await intake(work.sessions)) == ([message_id], [])
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(subscriber.receive(), 0.05)
        assert joined, "the cancelled request released ownership before commit finished"


async def intake(sessions):
    async with sessions() as session:
        pending = list(
            await session.scalars(
                select(Message.id)
                .where(Message.hermes_pending.is_(True))
                .order_by(Message.sequence)
            )
        )
        owners = list(
            await session.scalars(
                select(Pin.hermes_turn_message_id).where(Pin.hermes_turn_message_id.is_not(None))
            )
        )
    return pending, owners


@pytest.mark.parametrize("length, fail_commit", [(2000, False), (2001, False), (2001, True)])
async def test_cancelled_finalization_joins_commit_and_publishes_only_committed_events(
    fixture, monkeypatch, length, fail_commit
):
    client, base, _, work, _ = fixture
    answer = "é" * length
    notice = "\n\n[Reply truncated to fit this comment.]"
    expected_text = answer if length == 2000 else answer[: 2000 - len(notice)] + notice
    body = note()
    submit = base + "/comment-pins/thread"
    headers = {"If-Match": (await client.get(base)).headers["etag"]}
    response = await client.post(submit, headers=headers, json=body)
    assert response.status_code == 201
    item = response.json()
    bound = await work.claim_next()
    assert bound.message_id == item["message"]["id"]
    path = base + f"/comment-pins/{bound.pin_id}/thread"
    tag = (await client.get(base)).headers["etag"]
    entered, release, completed = asyncio.Event(), asyncio.Event(), asyncio.Event()
    commit = aiosqlite.Connection.commit

    async def hold_final_commit(connection):
        if entered.is_set():
            return await commit(connection)
        entered.set()
        try:
            await release.wait()
            if fail_commit:
                raise sqlite3.OperationalError("fixture final commit failure")
            await commit(connection)
        finally:
            completed.set()

    monkeypatch.setattr(aiosqlite.Connection, "commit", hold_final_commit)
    with work.events.subscribe(bound.project_id) as subscriber:
        finalize = asyncio.create_task(work.finish(bound, answer))
        try:
            await asyncio.wait_for(entered.wait(), 2)
            assert (await intake(work.sessions)) == ([], [bound.message_id])
            assert (await client.get(path)).json()["messages"] == [item["message"]]
            with pytest.raises(TimeoutError):
                await asyncio.wait_for(subscriber.receive(), 0.05)
            for _ in range(2):
                finalize.cancel()
                await asyncio.sleep(0)
            joined = not finalize.done()
        finally:
            release.set()
            with pytest.raises(asyncio.CancelledError):
                await finalize
        await asyncio.wait_for(completed.wait(), 2)
        thread = (await client.get(path)).json()
        assert thread["pin"]["status"] == "not_in_progress"
        if fail_commit:
            assert (await intake(work.sessions)) == ([], [bound.message_id])
            assert thread["messages"] == [item["message"]]
            assert (await client.get(base)).headers["etag"] == tag
            await work.recover_interrupted()
        else:
            assert len(thread["messages"]) == 2
            reply = thread["messages"][-1]
            assert reply["text"] == expected_text and not reply["is_solution"]
            assert reply["author_kind"] == "local_agent" and reply["author_id"] == bound.author_id
            event = await asyncio.wait_for(subscriber.receive(), 1)
            assert (
                event.entity,
                event.action,
                event.project_id,
                event.comment_id,
                event.message_id,
            ) == (
                "message",
                "created",
                bound.project_id,
                bound.pin_id,
                reply["id"],
            )
            assert await work.finish(bound, answer) is None  # Exact finalization replay.
            replay = await client.post(submit, headers=headers, json=body)
            assert replay.status_code == 201 and replay.json() == item
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(subscriber.receive(), 0.05)
        assert joined, "cancelled finalization did not join the final DB commit"
    assert (await client.get(path + "/scene-diff")).json()["state"] == "none"
    assert (await intake(work.sessions)) == ([], [])
    assert await work.claim_next() is None
    assert await work.finish(bound, "Duplicate question?") is None
    assert (await client.get(path)).json() == thread


@pytest.mark.parametrize("failure", ["transient", "finish", "persistent", "fatal"])
async def test_dispatcher_io_supervision_and_health(auth_app, monkeypatch, tmp_path, failure):
    settings = dispatcher_settings(
        tmp_path,
        jwt_secret=test_auth.SECRET,
        auth_second_factor="off",
        library_directory=tmp_path / "library",
    )
    app = create_app(settings, auth_app.state.project_repository)
    healthy_idle, fault = asyncio.Event(), asyncio.Event()
    claims, attempts, workers = 0, 0, []
    original_claim = HermesCommentWork.claim_next
    inject = False

    # aiosqlite's cursor is the path SQLAlchemy uses for a real claim statement.
    cursor_execute = aiosqlite.Cursor.execute

    async def cursor_with_fault(cursor, sql, *args, **kwargs):
        nonlocal attempts
        operation = sql.lstrip()
        target = "INSERT INTO comment_messages" if failure == "finish" else "BEGIN IMMEDIATE"
        if inject and (failure != "finish" or workers) and operation.startswith(target):
            attempts += 1
            if failure not in {"transient", "finish"} or attempts == 1:
                error = (
                    sqlite3.DatabaseError("database disk image is malformed")
                    if failure == "fatal"
                    else sqlite3.OperationalError("fixture I/O failure")
                )
                error.sqlite_errorcode = (
                    sqlite3.SQLITE_CORRUPT if failure == "fatal" else sqlite3.SQLITE_IOERR_WRITE
                )
                fault.set()
                raise error
        return await cursor_execute(cursor, sql, *args, **kwargs)

    async def observe_claim(work):
        nonlocal claims
        claims += 1
        result = await original_claim(work)
        if result is None:
            healthy_idle.set()
        return result

    async def worker(dispatcher, bound):
        workers.append(bound.message_id)
        await dispatcher.work.read_conversation(bound)
        return "Which cube?"

    async def verified_runtime(_):
        pass

    async def await_health(client, expected):
        async with asyncio.timeout(4):
            while True:
                result = await client.get("/health")
                if result.json().get("hermes_comment_dispatcher", "ok") == expected:
                    return result
                await asyncio.sleep(0.01)

    monkeypatch.setattr(aiosqlite.Cursor, "execute", cursor_with_fault)
    monkeypatch.setattr(HermesCommentWork, "claim_next", observe_claim)
    monkeypatch.setattr(HermesCommentWorkerSetup, "verify_runtime", verified_runtime)
    monkeypatch.setattr(HermesCommentDispatcher, "run_worker", worker)
    async with (
        app.router.lifespan_context(app),
        AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client,
    ):
        await asyncio.wait_for(healthy_idle.wait(), 2)
        assert (await await_health(client, "ok")).json() == {"status": "ok"}
        client.headers["Authorization"] = f"Bearer {await test_auth.sign_in(client)}"
        project = (await client.post("/api/v1/projects", json={"name": "Dispatcher"})).json()
        base = f"/api/v1/projects/{project['id']}"
        healthy_idle.clear()
        inject = True
        item = await client.post(
            base + "/comment-pins/thread",
            headers={"If-Match": (await client.get(base)).headers["etag"]},
            json=note(),
        )
        assert item.status_code == 201
        await asyncio.wait_for(fault.wait(), 1)
        if failure in {"transient", "finish"}:
            await asyncio.wait_for(healthy_idle.wait(), 2)
            assert (await await_health(client, "ok")).json() == {"status": "ok"}
            assert (await intake(app.state.project_repository.session_factory)) == ([], [])
            assert workers == [item.json()["message"]["id"]]
            saved = (await client.get(base + f"/comment-pins/{workers[0]}/thread")).json()
            assert [m["text"] for m in saved["messages"]] == (
                ["Hide cube"] if failure == "finish" else ["Hide cube", "Which cube?"]
            )
        else:
            health = await await_health(client, "failed")
            assert health.status_code == 503
            if failure == "fatal":
                assert attempts == 1
            else:
                assert 2 <= attempts <= 6
            assert not workers
            assert (await client.get(base)).status_code == 200
            assert (await intake(app.state.project_repository.session_factory)) == (
                [item.json()["message"]["id"]],
                [],
            )
        drained = claims
        await asyncio.sleep(0.15)
        assert drained == claims


@pytest.mark.parametrize("failure", ["corrupt", "transient-io", "unverified-tool", "constraint"])
async def test_dispatcher_supervises_scene_tool_faults_without_turn_replay(
    auth_app, monkeypatch, tmp_path, failure
):
    settings = dispatcher_settings(
        tmp_path,
        jwt_secret=test_auth.SECRET,
        auth_second_factor="off",
        library_directory=tmp_path / "library",
    )
    repository = auth_app.state.project_repository
    app = create_app(settings, repository)
    first_claimed, queued, settled = asyncio.Event(), asyncio.Event(), asyncio.Event()
    workers, driver_errors, rejections = [], [], []
    recovery_passes = 0
    cursor_execute = aiosqlite.Cursor.execute
    claim_next = HermesCommentWork.claim_next
    recover_interrupted = HermesCommentWork.recover_interrupted
    run = HermesCommentDispatcher.run

    async def cursor_with_fault(cursor, sql, *args, **kwargs):
        if "FROM scene_objects" in sql and "scene_objects.incarnation" in sql:
            if failure == "corrupt":
                error = sqlite3.DatabaseError("database disk image is malformed")
                error.sqlite_errorcode = sqlite3.SQLITE_CORRUPT
                raise error
            if failure == "transient-io" and not driver_errors:
                error = sqlite3.OperationalError("disk I/O error")
                error.sqlite_errorcode = sqlite3.SQLITE_IOERR_READ
                raise error
        return await cursor_execute(cursor, sql, *args, **kwargs)

    def observe_driver_wrap(context):
        error = context.sqlalchemy_exception
        if error is not None and hasattr(error.orig, "sqlite_errorcode"):
            driver_errors.append((type(error), error.orig.sqlite_errorcode))

    async def observe_claim(work):
        bound = await claim_next(work)
        if bound is None and queued.is_set():
            settled.set()  # Drain became idle after processing the admitted jobs.
        return bound

    async def observe_recovery(work):
        nonlocal recovery_passes
        await recover_interrupted(work)
        recovery_passes += 1

    async def observe_run(dispatcher):
        await run(dispatcher)
        settled.set()  # A fatal storage error stopped the drain.

    async def verified_runtime(_):
        pass

    async def worker(dispatcher, bound):
        workers.append(bound.message_id)
        first_claimed.set()
        await queued.wait()
        # Replace only the external peer: exercise the real IPC router and SQL-backed tools.
        reader = asyncio.StreamReader()

        def send(frame):
            reader.feed_data((json.dumps(frame) + "\n").encode())

        class Peer:
            def write(self, payload):
                response = json.loads(payload)
                if "conversation" in response:
                    assert response["conversation"]["message"] == "Hide cube"
                    send({"tool": QUERY_TOOL, "args": {}})
                elif response.get("ok"):
                    if failure == "unverified-tool" and len(workers) == 1:
                        send({"tool": "create_proposal", "args": {}})
                    else:
                        send({"done": "Which cube?"})
                elif not response["ok"]:
                    rejections.append(response["error"])
                    send({"done": "I cannot publish changes."})

            async def drain(self):
                pass

        return await dispatcher.serve(bound, reader, Peer())

    monkeypatch.setattr(aiosqlite.Cursor, "execute", cursor_with_fault)
    monkeypatch.setattr(HermesCommentWork, "claim_next", observe_claim)
    monkeypatch.setattr(HermesCommentWork, "recover_interrupted", observe_recovery)
    monkeypatch.setattr(HermesCommentDispatcher, "run", observe_run)
    monkeypatch.setattr(HermesCommentWorkerSetup, "verify_runtime", verified_runtime)
    monkeypatch.setattr(HermesCommentDispatcher, "run_worker", worker)
    event.listen(repository.engine.sync_engine, "handle_error", observe_driver_wrap)
    async with (
        app.router.lifespan_context(app),
        AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client,
    ):
        client.headers["Authorization"] = f"Bearer {await test_auth.sign_in(client)}"
        project = (await client.post("/api/v1/projects", json={"name": "Dispatcher"})).json()
        base = f"/api/v1/projects/{project['id']}"
        if failure == "constraint":
            async with repository.session_factory.begin() as session:
                await session.execute(
                    text("""CREATE TRIGGER reject_first_reply
                    BEFORE INSERT ON comment_messages
                    WHEN NEW.author_kind = 'local_agent' AND NEW.pin_id = (
                        SELECT id FROM comment_pins ORDER BY rowid LIMIT 1
                    ) BEGIN SELECT RAISE(ABORT, 'fixture constraint'); END""")
                )
        messages = []
        for index in range(2):
            response = await client.post(
                base + "/comment-pins/thread",
                headers={"If-Match": (await client.get(base)).headers["etag"]},
                json=note(),
            )
            assert response.status_code == 201
            messages.append(response.json()["message"]["id"])
            if index == 0:
                await asyncio.wait_for(first_claimed.wait(), 2)
        queued.set()
        await asyncio.wait_for(settled.wait(), 4)
        health = await client.get("/health")
        ordinary = await client.get(base)
        assert ordinary.status_code == 200 and ordinary.json()["id"] == project["id"]
        pending, owners = await intake(repository.session_factory)
        assert recovery_passes == (2 if failure == "transient-io" else 1)
        if failure == "corrupt":
            assert (health.status_code, health.json()) == (
                503,
                {"status": "degraded", "hermes_comment_dispatcher": "failed"},
            )
            assert pending == messages[1:] and owners == messages[:1]
            assert workers == messages[:1]
            assert driver_errors == [(DatabaseError, sqlite3.SQLITE_CORRUPT)]
        else:
            assert health.status_code == 200 and health.json() == {"status": "ok"}
            assert (pending, owners) == ([], []) and workers == messages
            replies = [
                (await client.get(base + f"/comment-pins/{mid}/thread")).json()["messages"][1:]
                for mid in messages
            ]
            assert [reply["text"] for reply in replies[1]] == ["Inspected scene", "Which cube?"]
            for mid in messages:
                assert (await client.get(base + f"/comment-pins/{mid}/thread/scene-diff")).json()[
                    "state"
                ] == "none"
            if failure == "transient-io":
                assert [reply["text"] for reply in replies[0]] == ["Scene inspection failed"]
                assert driver_errors == [(OperationalError, sqlite3.SQLITE_IOERR_READ)]
            elif failure == "constraint":
                assert replies[0] == []
                assert driver_errors == [(IntegrityError, sqlite3.SQLITE_CONSTRAINT_TRIGGER)]
            else:
                assert [reply["text"] for reply in replies[0]] == [
                    "Inspected scene",
                    "Proposal was not published",
                    "I cannot publish changes.",
                ]
                assert driver_errors == []
                assert rejections == ["Invalid proposal operations or summary"]


async def test_dispatcher_retries_a_real_sqlite_writer_lock_without_idle_polling(
    fixture, monkeypatch, tmp_path
):
    client, base, change, work, _ = fixture
    observed_error, idle = asyncio.Event(), asyncio.Event()
    claim = work.claim_next
    attempts = 0

    async def claim_with_short_busy_timeout():
        nonlocal attempts
        attempts += 1
        try:
            result = await claim()
        except OperationalError:
            observed_error.set()
            raise
        if result is None:
            idle.set()
        return result

    async def run_worker(bound):
        await work.read_conversation(bound)
        return "Which cube?"

    dispatcher = make_dispatcher(work, dispatcher_settings(tmp_path))
    monkeypatch.setattr(work, "claim_next", claim_with_short_busy_timeout)
    monkeypatch.setattr(dispatcher, "run_worker", run_worker)
    async with work.sessions() as session:
        await session.execute(text("PRAGMA busy_timeout=1"))
    task = asyncio.create_task(dispatcher.run())
    try:
        await asyncio.wait_for(idle.wait(), 2)
        initial = attempts
        await asyncio.sleep(0.15)
        assert attempts == initial
        idle.clear()
        response = await change("POST", "/comment-pins/thread", note())
        assert response.status_code == 201
        with closing(sqlite3.connect(dispatcher.database)) as writer:
            writer.execute("BEGIN IMMEDIATE")
            dispatcher.notify()
            await asyncio.wait_for(observed_error.wait(), 7)
            writer.rollback()
        # No second wake is needed to recover outstanding drain work.
        await asyncio.wait_for(idle.wait(), 2)
        path = base + f"/comment-pins/{response.json()['pin']['id']}/thread"
        assert len((await client.get(path)).json()["messages"]) == 2
        assert await intake(work.sessions) == ([], [])
        drained = attempts
        await asyncio.sleep(0.15)
        assert attempts == drained
    finally:
        task.cancel()
        with suppress(asyncio.CancelledError, OperationalError):
            await task


async def test_same_millisecond_owner_revisions_cannot_revive_claimed_or_pending_input(
    fixture, monkeypatch
):
    client, base, change, work, _ = fixture
    monkeypatch.setattr(comment_message_mutations, "comment_time", lambda: 123)
    original = note()
    item = (await change("POST", "/comment-pins/thread", original)).json()
    bound = await work.claim_next()
    assert bound.message_version == 1
    assert (await work.read_conversation(bound))["message"] == original["text"]
    pin = item["pin"]["id"]
    thread = f"/comment-pins/{pin}/thread"
    path = thread + f"/messages/{item['message']['id']}"
    first = await change("PATCH", path, {"text": "Temporary"})
    second = await change("PATCH", path, {"text": original["text"]})
    assert first.json()["message"]["edited_at"] == second.json()["message"]["edited_at"] == 123
    with pytest.raises(TurnStale, match="message was changed or removed"):
        await inspect(work, bound, {})
    async with work.sessions() as session:
        owner = await session.get(Pin, pin)
        assert owner.hermes_turn_message_id == bound.message_id
    with work.events.subscribe(bound.project_id) as subscriber:
        assert await work.finish(bound, "s" * 2001) is None
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(subscriber.receive(), 0.05)
    assert await intake(work.sessions) == ([], [])
    item2 = (
        await change("POST", thread, {"text": "Pending", "client_message_id": str(uuid4())})
    ).json()
    assert (await intake(work.sessions))[0] == [item2["message"]["id"]]
    path2 = thread + f"/messages/{item2['message']['id']}"
    assert (await change("PATCH", path2, {"text": "Edit pending input"})).status_code == 200
    assert await work.claim_next() is None
    saved = (await client.get(base + thread)).json()
    assert saved["pin"]["status"] == "not_in_progress" and len(saved["messages"]) == 2


async def test_thread_owners_serialize_recover_and_do_not_cross_scope(fixture):
    client, base, change, work, _ = fixture
    first = (await change("POST", "/comment-pins/thread", note())).json()
    thread = f"/comment-pins/{first['pin']['id']}/thread"
    follow = (
        await change("POST", thread, {"text": "Follow-up", "client_message_id": str(uuid4())})
    ).json()
    other = (await change("POST", "/comment-pins/thread", {**note(), "text": "Unrelated"})).json()
    a, b = await asyncio.gather(work.claim_next(), work.claim_next())
    a, b = sorted((a, b), key=lambda bound: bound.pin_id != first["pin"]["id"])
    assert (a.message_id, b.message_id) == (first["message"]["id"], other["message"]["id"])
    assert await work.claim_next() is None
    assert (await work.read_conversation(a))["prior_messages"] == []
    for wrong in (
        replace(a, project_id="foreign"),
        replace(a, pin_id=b.pin_id),
        replace(a, message_id=follow["message"]["id"]),
    ):
        with pytest.raises(TurnStale):
            await inspect(work, wrong, {})
        assert await work.finish(wrong, "Cannot publish across scope") is None
    # Simulate the singleton's next startup after both turn owners die. No reply
    # is invented or replayed; the not-yet-consumed follow-up remains eligible.
    await work.recover_interrupted()
    assert (await intake(work.sessions)) == ([follow["message"]["id"]], [])
    for interrupted in (a, b):
        assert await work.finish(interrupted, "Late answer") is None
    next_turn = await work.claim_next()
    assert next_turn.message_id == follow["message"]["id"]
    assert (await work.read_conversation(next_turn))["prior_messages"] == [
        {"author_kind": "human", "text": first["message"]["text"]}
    ]
    result = await work.finish(next_turn, "Answer to follow-up")
    assert await work.finish(next_turn, "Duplicate") is None
    assert await work.claim_next() is None
    saved = (await client.get(base + thread)).json()
    assert [m["id"] for m in saved["messages"]] == [a.message_id, next_turn.message_id, result]


async def test_restoring_a_pin_does_not_restore_retired_turn_ownership(fixture):
    client, base, change, work, _ = fixture
    first = (await change("POST", "/comment-pins/thread", note())).json()
    pin = first["pin"]["id"]
    path = f"/comment-pins/{pin}/thread"
    bound = await work.claim_next()
    follow = await change("POST", path, {"text": "Pending", "client_message_id": str(uuid4())})
    assert follow.status_code == 201
    assert await intake(work.sessions) == ([follow.json()["message"]["id"]], [bound.message_id])
    for destination in ("anchor", "comment"):
        body = {"destination": destination, "marker_id": pin, "client_conversion_id": str(uuid4())}
        if destination == "anchor":
            body["lift"] = 0.75
        result = await change("POST", "/comment-pins/convert", body)
        assert result.status_code == 200, result.text
        with pytest.raises(TurnStale):
            await work.read_conversation(bound)
        assert await intake(work.sessions) == ([], [])
    assert await work.finish(bound, "Late reply") is None
    assert await work.claim_next() is None
    assert (await client.get(base + path)).json()["messages"] == [
        first["message"],
        follow.json()["message"],
    ]


async def test_conversion_settles_only_its_started_tools_atomically(fixture, monkeypatch):
    client, base, change, work, bound, path, args, target = await proposal_turn(fixture)
    snapshot = await inspect_target(work, bound, target)
    completed = await work.begin_tool(bound, QUERY_TOOL)
    await work.finish_tool(bound, completed, success=True)
    retired = await work.begin_tool(bound, "create_proposal")
    interrupted_read = await work.begin_tool(bound, QUERY_TOOL)
    assert (
        await change("POST", path, {"text": "Pending", "client_message_id": str(uuid4())})
    ).status_code == 201
    other = await change("POST", "/comment-pins/thread", {**note(), "text": "Other pin"})
    assert other.status_code == 201
    sibling = await work.claim_next()
    other_tool = await work.begin_tool(sibling, QUERY_TOOL)
    scene = (await client.get(base + "/scene-objects")).json()
    payload = {
        "destination": "anchor",
        "marker_id": bound.pin_id,
        "client_conversion_id": str(uuid4()),
        "lift": 0.75,
    }
    foreign = (await client.post("/api/v1/projects", json={"name": "Foreign"})).json()
    foreign_base = f"/api/v1/projects/{foreign['id']}"
    foreign_tag = (await client.get(foreign_base)).headers["etag"]
    rejected = await client.post(
        foreign_base + "/comment-pins/convert", json=payload, headers={"If-Match": foreign_tag}
    )
    assert rejected.status_code == 404
    assert (await client.get(foreign_base)).headers["etag"] == foreign_tag
    entered, release = asyncio.Event(), asyncio.Event()
    commit = aiosqlite.Connection.commit

    async def hold_commit(connection):
        if not entered.is_set():
            entered.set()
            await release.wait()
        await commit(connection)

    monkeypatch.setattr(aiosqlite.Connection, "commit", hold_commit)
    with work.events.subscribe(bound.project_id) as subscriber:
        raising = asyncio.create_task(change("POST", "/comment-pins/convert", payload))
        try:
            await asyncio.wait_for(entered.wait(), 2)
            before = (await client.get(base + path)).json()["messages"]
            assert [m["tool_activity"]["state"] for m in before[1:4]] == [
                "succeeded",
                "started",
                "started",
            ]
            with pytest.raises(TimeoutError):
                await asyncio.wait_for(subscriber.receive(), 0.02)
        finally:
            release.set()
            response = await raising
        assert response.status_code == 200, response.text
        # A committed thread deletion/creation invalidates the inaccessible/restored
        # thread as a whole; no separate activity event is needed while suspended.
        event = await asyncio.wait_for(subscriber.receive(), 1)
        assert (event.action, event.comment_id) == ("deleted", bound.pin_id)
        assert (await client.get(base + path)).status_code == 404
        restored = await change(
            "POST",
            "/comment-pins/convert",
            {
                "destination": "comment",
                "marker_id": bound.pin_id,
                "client_conversion_id": str(uuid4()),
            },
        )
        assert restored.status_code == 200, restored.text
        event = await asyncio.wait_for(subscriber.receive(), 1)
        assert (event.action, event.comment_id) == ("created", bound.pin_id)
        current = (await client.get(base + path)).json()["messages"]
        assert [m["id"] for m in current] == [m["id"] for m in before]
        assert current[1] == before[1] and current[1]["id"] == completed
        for entry, activity_id in zip(current[2:4], (retired, interrupted_read), strict=True):
            assert entry["id"] == activity_id and entry["tool_activity"]["state"] == "failed"
            assert entry["tool_activity"]["finished_at"] is not None
            assert entry["tool_activity"]["proposal_version_id"] is None
        assert await work.finish(bound, "Late reply after restore") is None
        with pytest.raises(ToolRejected):
            await work.publish(bound, retired, snapshot, args)
        with pytest.raises(TurnStale):
            await work.begin_tool(bound, QUERY_TOOL)
        assert await work.claim_next() is None
        unrelated = (await client.get(base + f"/comment-pins/{sibling.pin_id}/thread")).json()
        assert unrelated["messages"][-1]["id"] == other_tool
        assert unrelated["messages"][-1]["tool_activity"]["state"] == "started"
        await inspect(work, sibling, {})
        assert (await client.get(base + path + "/scene-proposals")).json()["versions"] == []
        assert (await client.get(base + "/scene-objects")).json() == scene
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(subscriber.receive(), 0.02)


async def test_reply_does_not_replace_manual_proposal_or_touch_saved_scene(fixture, auth_app):
    client, base, change, work, _ = fixture
    placement = (await change("POST", "/scene-objects", {"primitive": '{"type":"cube"}'})).json()
    item = (await change("POST", "/comment-pins/thread", note())).json()
    bound = await work.claim_next()
    assert bound.message_id == item["message"]["id"]
    route = base + f"/comment-pins/{bound.pin_id}/thread"
    legacy = auth_app.state.comment_scene_diffs
    expected = await legacy.replace(
        bound.project_id,
        bound.pin_id,
        ReplaceCommentSceneDiff(
            revision=0,
            operations=[
                {"op": "update_model", "object_id": placement["id"], "changes": {"visible": False}}
            ],
        ),
    )
    scene_before = (await client.get(base + "/scene-objects")).json()
    await work.finish(bound, "There is a manual draft, not applied.")
    assert (await client.get(route + "/scene-diff")).json() == expected.model_dump(mode="json")
    assert (await client.get(base + "/scene-objects")).json() == scene_before
    reply = (await client.get(route)).json()["messages"][-1]
    assert reply["author_kind"] == "local_agent" and not reply["is_solution"]
    assert (await intake(work.sessions)) == ([], [])


async def test_parked_operation_validator_rejects_foreign_and_unallowlisted_changes(fixture):
    _, base, change, work, _ = fixture
    placement = (await change("POST", "/scene-objects", {"primitive": '{"type":"cube"}'})).json()
    await change("POST", "/comment-pins/thread", note())
    bound = await work.claim_next()
    assert bound.project_id == base.rsplit("/", 1)[-1]
    async with work.sessions() as session:
        valid = {"op": "update_model", "object_id": placement["id"], "changes": {"visible": False}}
        operations = ReplaceCommentSceneDiff(revision=0, operations=[valid]).operations
        await work.validate_scene_operations(session, bound, operations)
        for op, match in (
            ({**valid, "object_id": str(uuid4())}, "existing placement"),
            ({**valid, "changes": {"parent_id": None}}, "allowed transform/visibility"),
            (
                {
                    "op": "create_model",
                    "object_id": str(uuid4()),
                    "data": {"name": "New", "primitive": {"type": "cube"}},
                },
                "Only model/light transforms",
            ),
        ):
            with pytest.raises(ToolRejected, match=match):
                await work.validate_scene_operations(
                    session, bound, ReplaceCommentSceneDiff(revision=0, operations=[op]).operations
                )
