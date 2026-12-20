from datetime import UTC, datetime
from uuid import uuid4

import pytest
from sqlalchemy import event, insert, select

from camera_path.persistence.database import create_engine_and_session_factory
from camera_path.persistence.project_bounds import refresh_project_bbox
from camera_path.persistence.records import (
    Base,
    CommentPinRecord,
    LibraryAssetFileRecord,
    LibraryAssetRecord,
    ProjectRecord,
    SceneObjectIdentityRecord,
    SceneObjectRecord,
)
from camera_path.repositories.exceptions import ReferenceConflictError
from camera_path.repositories.scene_object import SceneObjectRepository
from camera_path.services.auth import EditorPrincipal
from camera_path.services.comment_events import CommentEventHub
from camera_path.services.comment_pins import append_reply
from camera_path.services.comment_scene_commits import (
    CommentSceneCommits,
    PublishCommentSceneCommit,
)

EDITOR = EditorPrincipal("test-editor", "editor", "test-session")
CUBE = {"type": "cube"}


@pytest.fixture
async def history(tmp_path):
    engine, sessions = create_engine_and_session_factory(f"sqlite+aiosqlite:///{tmp_path / 'db'}")
    try:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with sessions.begin() as session:
            await session.execute(
                insert(ProjectRecord), [{"id": p, "name": p} for p in ("p", "other")]
            )
            await session.execute(
                insert(CommentPinRecord),
                [
                    dict(id=pin, project_id="p", position_x=0, position_y=0, position_z=0)
                    for pin in ("thread", "sibling")
                ],
            )
            for pin in ("thread", "sibling"):
                append_reply(session, pin, "Review", author_id=EDITOR.user_id, message_id=pin)
            await session.execute(
                insert(SceneObjectIdentityRecord), {"id": "foreign", "project_id": "other"}
            )
            await session.execute(
                insert(SceneObjectRecord),
                dict(
                    id="foreign",
                    project_id="other",
                    name="Other",
                    sort_order=0,
                    primitive='{"type":"cube"}',
                    position_x=25,
                ),
            )
            await refresh_project_bbox(session, "other")

        queries = []

        @event.listens_for(engine.sync_engine, "after_cursor_execute")
        def record_writes(_conn, cursor, statement, parameters, _context, executemany):
            if statement.startswith("UPDATE scene_objects SET sort_order"):
                assert len(parameters) < 999
                queries.append(("order", cursor.rowcount, executemany))
            elif statement.startswith("UPDATE projects SET bbox"):
                queries.append(("bounds", cursor.rowcount, executemany))

        yield CommentSceneCommits(SceneObjectRepository(sessions), CommentEventHub()), queries
    finally:
        await engine.dispose()


def create(object_id, **data):
    return {"op": "create", "object_id": object_id, "data": {"name": "Object", **data}}


def cube(object_id, x, **data):
    return create(object_id, primitive=CUBE, position=[x, 0, 0], **data)


def update(object_id, **changes):
    return {"op": "update", "object_id": object_id, "changes": changes}


def delete(object_id):
    return {"op": "delete", "object_id": object_id}


async def publish(service, revision, *commands, pin="thread"):
    data = PublishCommentSceneCommit(forward=commands, result={"text": "Result"})
    receipt, new_revision = await service.publish("p", pin, revision, data, EDITOR)
    assert new_revision == revision + 1
    return receipt.commit


async def scene(service, project_id="p"):
    async with service.sessions() as session:
        p = await session.get(ProjectRecord, project_id)
        order = (
            await session.execute(
                select(SceneObjectRecord.id, SceneObjectRecord.sort_order)
                .where(SceneObjectRecord.project_id == project_id)
                .order_by(SceneObjectRecord.sort_order, SceneObjectRecord.id)
            )
        ).all()
        return order, p.bbox, p.revision


async def seed_cubes(service, ids):
    async with service.sessions.begin() as session:
        await session.execute(
            insert(SceneObjectIdentityRecord), [dict(id=i, project_id="p") for i in ids]
        )
        await session.execute(
            insert(SceneObjectRecord),
            [
                dict(
                    id=i,
                    project_id="p",
                    name="Cube",
                    primitive='{"type":"cube"}',
                    sort_order=n,
                    position_x=n,
                )
                for n, i in enumerate(ids)
            ],
        )


async def test_maximum_delete_batch_uses_set_based_order_writes_and_one_bounds_refresh(history):
    service, queries = history
    all_ids = [str(i) for i in range(300)]
    await seed_cubes(service, all_ids)
    base = await publish(service, 0, update(all_ids[0], position=[0, 0, 0]))
    before = await scene(service)
    foreign = await scene(service, "other")
    queries.clear()
    tail = await publish(service, 1, *(delete(i) for i in all_ids[2:102]))
    assert [op.object_id for op in tail.inverse] == all_ids[2:102][::-1]
    assert [op.data.sort_order for op in tail.inverse] == [2] * 100
    assert queries.count(("bounds", 1, False)) == 1
    order_writes = [entry for entry in queries if entry[0] == "order"]
    assert len(order_writes) <= 200 and not any(many for _, _, many in order_writes)
    # At most two writes per displaced survivor; never rewrite the first two placements.
    assert sum(count for _, count, _ in order_writes) <= 2 * sum(range(199, 299))
    remaining = all_ids[:2] + all_ids[102:]
    assert (await scene(service))[0] == [(obj, i) for i, obj in enumerate(remaining)]

    queries.clear()
    result, revision = await service.restore("p", "thread", base.id, 2, EDITOR)
    assert result.discarded_commit_ids == [tail.id] and revision == 3
    assert queries.count(("bounds", 1, False)) == 1
    assert sum(kind == "order" for kind, _, _ in queries) <= 200
    assert await scene(service) == (*before[:2], 3)
    assert await scene(service, "other") == foreign


async def test_large_ordinary_reorder_keeps_dense_order_with_bounded_bind_count(history):
    service, queries = history
    all_ids = [str(i) for i in range(400)]
    await seed_cubes(service, all_ids)
    repository = SceneObjectRepository(service.sessions)
    async with service.sessions.begin() as session:
        record = await repository.update(session, "p", all_ids[0], {"sort_order": 399})
        assert record.sort_order == 399
    assert (await scene(service))[0] == [
        (obj, i) for i, obj in enumerate(all_ids[1:] + all_ids[:1])
    ]
    assert len(queries) <= 3 and all(kind == "order" and not many for kind, _, many in queries)


async def test_mixed_history_restores_exact_order_and_bounds_once_across_the_tail(history):
    service, queries = history
    small = {"asset_id": "asset", "file_id": "small"}
    large = {"asset_id": "asset", "file_id": "large"}
    async with service.sessions.begin() as session:
        await session.execute(
            insert(LibraryAssetRecord),
            dict(
                id="asset",
                name="Model",
                format="ply",
                object_key="asset.ply",
                size_bytes=1,
                status="ready",
                created_at=datetime.now(UTC),
            ),
        )
        await session.execute(
            insert(LibraryAssetFileRecord),
            [
                dict(
                    asset_id="asset",
                    id="small",
                    format="ply",
                    object_key="small.ply",
                    size_bytes=1,
                    position=0,
                    is_primary=True,
                    bbox={"min": [-1, -1, -1], "max": [1, 1, 1]},
                ),
                dict(
                    asset_id="asset",
                    id="large",
                    format="ply",
                    object_key="large.ply",
                    size_bytes=1,
                    position=1,
                    is_primary=False,
                    bbox={"min": [-4, -3, -2], "max": [4, 3, 2]},
                ),
            ],
        )
    model, left, right, inserted, extra, sibling = [str(uuid4()) for _ in range(6)]
    base = await publish(service, 0, create(model, asset=small), cube(left, -5), cube(right, 5))
    assert queries.count(("bounds", 1, False)) == 1
    original_bounds = {"min": [-5.5, -1, -1], "max": [5.5, 1, 1]}
    assert (await scene(service))[1] == original_bounds

    queries.clear()
    tail = await publish(
        service,
        1,
        cube(inserted, 12, sort_order=1),
        update(model, asset=large),
        delete(left),
        update(inserted, position=[20, 0, 0]),
    )
    assert tail.inverse[1].data.sort_order == 2
    assert queries.count(("bounds", 1, False)) == 1
    queries.clear()
    newest = await publish(service, 2, cube(extra, 3, sort_order=2), delete(right))
    assert newest.inverse[0].data.sort_order == 3
    assert queries.count(("bounds", 1, False)) == 1
    outside = await publish(service, 3, cube(sibling, 2), pin="sibling")
    assert await scene(service) == (
        [(model, 0), (inserted, 1), (extra, 2), (sibling, 3)],
        {"min": [-4, -3, -2], "max": [20.5, 3, 2]},
        4,
    )

    queries.clear()
    restored, revision = await service.restore("p", "thread", base.id, 4, EDITOR)
    assert restored.discarded_commit_ids == [newest.id, tail.id] and revision == 5
    assert queries.count(("bounds", 1, False)) == 1
    restored_order = [(model, 0), (left, 1), (right, 2), (sibling, 3)]
    assert await scene(service) == (restored_order, original_bounds, 5)
    assert await service.list("p", "sibling") == ([outside], 5)
    assert await service.list("p", "thread") == ([base], 5)

    queries.clear()
    assert (await service.restore("p", "thread", base.id, 5, EDITOR))[1] == 5
    await publish(service, 5, update(model, name="New name"))
    assert queries == []


async def test_failed_publish_and_restore_do_not_persist_reordered_rows_or_bounds(history):
    service, queries = history
    a, b, c = [str(uuid4()) for _ in range(3)]
    base = await publish(service, 0, cube(a, 0), cube(b, 5), cube(c, 9))
    before = await scene(service)
    queries.clear()
    with pytest.raises(ReferenceConflictError, match=r"forward\[1\]"):
        await publish(service, 1, delete(a), update("missing", name="Invalid"))
    assert await scene(service) == before
    assert not any(kind == "bounds" for kind, _, _ in queries)
    assert await service.list("p", "thread") == ([base], 1)

    tail = await publish(service, 1, update(c, position=[5, 0, 0]), delete(a))
    await publish(service, 2, delete(c), pin="sibling")
    before = await scene(service)
    queries.clear()
    with pytest.raises(ReferenceConflictError, match=r"inverse\[1\]"):
        await service.restore("p", "thread", base.id, 3, EDITOR)
    assert await scene(service) == before
    assert any(kind == "order" for kind, _, _ in queries)
    assert not any(kind == "bounds" for kind, _, _ in queries)
    assert await service.list("p", "thread") == ([base, tail], 3)
