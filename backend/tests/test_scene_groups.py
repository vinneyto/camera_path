import math

import numpy as np
import pytest
from sqlalchemy import select, update
from test_job_completion import setup as completion_setup  # noqa: F401
from test_scene_objects import mutate, scene  # noqa: F401

from camera_path.persistence.records import LibraryAssetFileRecord, ProjectRecord, SceneObjectRecord
from camera_path.services import scene_objects
from camera_path.services.revisions import advance_project_revision, lock_project_revision
from camera_path.services.scene_group_planner import SceneGroupNode, plan_group


def world_matrices(objects):
    by_id = {row["id"]: row for row in objects}

    def world(row):
        if row["local_matrix"] is not None:
            local = np.array(row["local_matrix"]).reshape(4, 4, order="F")
        else:
            x, y, z, w = row["quaternion"]
            xprod = np.array([[0, -z, y], [z, 0, -x], [-y, x, 0]])
            local = np.eye(4)
            local[:3, :3] = (np.eye(3) + 2 * w * xprod + 2 * xprod @ xprod) * row["scale"]
            local[:3, 3] = row["position"]
        parent = row["parent_id"]
        return local if parent is None else world(by_id[parent]) @ local

    return {row["id"]: world(row) for row in objects}


async def test_group_and_ungroup_fully_preserve_world_matrices_and_references(scene):  # noqa: F811
    app, client, asset, url = scene
    cube = {"primitive": '{"type":"cube"}'}
    r = (0, 0, math.sin(0.31), math.cos(0.31))
    async with app.state.project_repository.session_factory.begin() as session:
        imported_file = await session.get(LibraryAssetFileRecord, (asset["id"], "ply"))
        imported_file.bbox = {"min": [-1, -2, -3], "max": [1, 2, 3]}

    async def place(**data):
        return (await mutate(client, url, data=data)).json()["id"]

    a = await place(**cube, quaternion=r, scale=[4, 2, 1], position=[3, 4, 5])
    b = await place(**cube, quaternion=r, scale=[3, 1, 2], position=[-2, 7, 1])
    left = await place(parent_id=a, quaternion=r, position=[2, 3, 4], **cube)
    right = await place(parent_id=b, library_asset_id=asset["id"], library_asset_file_id="ply")
    leaf = await place(parent_id=left, position=[3, 0, 1], **cube)
    await mutate(client, f"{url}/{a}", "PATCH", {"visible": False}, 200)
    saved = await client.get(url)
    by_id = {row["id"]: row for row in saved.json()}
    before = world_matrices(saved.json())
    assert abs(np.dot(before[left][:3, 0], before[left][:3, 1])) > 1
    project_url = url.removesuffix("/scene-objects")
    old_bbox = (await client.get(project_url)).json()["bbox"]
    assert old_bbox is not None

    response = await mutate(client, url + "/group", data={"object_ids": [right, leaf, left]})
    group = response.json()
    assert int(response.headers["etag"].strip('"')) == int(saved.headers["etag"].strip('"')) + 1
    assert group["group"] and group["parent_id"] is None
    assert all(
        group[key] is None
        for key in (
            "library_asset_id",
            "library_asset_file_id",
            "primitive",
            "light",
            "format",
            "download_url",
        )
    )
    assert group["position"] == pytest.approx(before[left][:3, 3])
    grouped_response = await client.get(url)
    assert grouped_response.headers["etag"] == response.headers["etag"]
    grouped = {row["id"]: row for row in grouped_response.json()}
    assert grouped[left]["parent_id"] == grouped[right]["parent_id"] == group["id"]
    assert grouped[leaf] == by_id[leaf]
    assert not grouped[left]["visible"] and grouped[right]["visible"]
    for key in ("library_asset_id", "library_asset_file_id", "download_url", "format"):
        assert grouped[right][key] == by_id[right][key]
    assert grouped[left]["local_matrix"] is not None
    grouped_world = world_matrices(grouped.values())
    for object_id, matrix in before.items():
        np.testing.assert_allclose(grouped_world[object_id], matrix, atol=1e-12)
    grouped_bbox = (await client.get(project_url)).json()["bbox"]
    for axis, values in old_bbox.items():
        assert grouped_bbox[axis] == pytest.approx(values)

    nested = await mutate(client, url + "/group", data={"object_ids": [right, left]})
    inner = nested.json()
    assert inner["parent_id"] == group["id"] and inner["group"]
    rows = {row["id"]: row for row in (await client.get(url)).json()}
    assert rows[left]["parent_id"] == rows[right]["parent_id"] == inner["id"]
    assert rows[leaf] == by_id[leaf]
    nested_world = world_matrices(rows.values())
    for object_id, matrix in before.items():
        np.testing.assert_allclose(nested_world[object_id], matrix, atol=1e-12)
    await mutate(client, f"{url}/{inner['id']}/ungroup", expected=204)

    await app.state.project_repository.close()
    assert (await client.get(url)).json() == grouped_response.json()
    await mutate(client, f"{url}/{group['id']}", "DELETE", expected=409)
    await mutate(client, f"{url}/{group['id']}", "PATCH", {"parent_id": leaf}, 422)
    await mutate(client, f"{url}/{left}", "PATCH", {"quaternion": [0, 0, 0, 1]}, 422)
    assert (await client.get(url)).json() == grouped_response.json()

    await mutate(client, f"{url}/{group['id']}", "PATCH", {"visible": False}, 200)
    ungrouped_response = await mutate(client, f"{url}/{group['id']}/ungroup", expected=204)
    readback = await client.get(url)
    assert readback.headers["etag"] == ungrouped_response.headers["etag"]
    ungrouped = {row["id"]: row for row in readback.json()}
    assert set(ungrouped) == set(before)
    assert ungrouped[left]["parent_id"] is ungrouped[right]["parent_id"] is None
    assert not ungrouped[left]["visible"] and not ungrouped[right]["visible"]
    assert ungrouped[leaf] == by_id[leaf]
    ungrouped_world = world_matrices(ungrouped.values())
    for object_id, matrix in before.items():
        np.testing.assert_allclose(ungrouped_world[object_id], matrix, atol=1e-12)


async def test_group_failure_after_sql_and_stale_database_fence_roll_back(scene, monkeypatch):  # noqa: F811
    app, client, _, url = scene
    repo = app.state.scene_object_service.repository
    ids = [
        (await mutate(client, url, data={"primitive": '{"type":"cube"}'})).json()["id"]
        for _ in range(2)
    ]
    project_id = url.split("/")[-2]
    saved = await client.get(url)

    class ForcedFailure(RuntimeError):
        pass

    # Execute through the direct service transaction, then fail after the group and
    # both parent changes reach SQL. No injected error needs to escape a real HTTP server.
    original_group = repo.group

    async def fail_after_writes(session, *args, **kwargs):
        await original_group(session, *args, **kwargs)
        changed = (await session.scalars(select(SceneObjectRecord))).all()
        assert len(changed) == 3 and sum(row.parent_id is not None for row in changed) == 2
        raise ForcedFailure

    with monkeypatch.context() as patch:
        patch.setattr(repo, "group", fail_after_writes)
        with pytest.raises(ForcedFailure):
            await client.post(
                url + "/group",
                json={"object_ids": ids},
                headers={"If-Match": saved.headers["etag"]},
            )
    after_failure = await client.get(url)
    assert (
        after_failure.json() == saved.json()
        and after_failure.headers["etag"] == saved.headers["etag"]
    )
    async with repo.sessions() as session:
        assert (await session.get(ProjectRecord, project_id)).scene_object_sequence == 2

    advance = scene_objects.advance_project_revision

    async def advance_after_independent_write(session, target, expected):
        async with repo.sessions.begin() as writer:
            await writer.execute(
                update(ProjectRecord)
                .where(ProjectRecord.id == project_id)
                .values(revision=expected + 1)
            )
        return await advance(session, target, expected)

    with monkeypatch.context() as patch:
        patch.setattr(scene_objects, "advance_project_revision", advance_after_independent_write)
        conflict = await client.post(
            url + "/group", json={"object_ids": ids}, headers={"If-Match": saved.headers["etag"]}
        )
    assert conflict.status_code == 409
    current = await client.get(url)
    assert current.json() == saved.json()
    assert int(current.headers["etag"].strip('"')) == int(saved.headers["etag"].strip('"')) + 1

    grouped = await mutate(client, url + "/group", data={"object_ids": ids})
    group_id = grouped.json()["id"]
    group_url = f"{url}/{group_id}/ungroup"
    original_ungroup = repo.ungroup

    async def fail_after_removal(session, *args, **kwargs):
        await original_ungroup(session, *args, **kwargs)
        assert await session.get(SceneObjectRecord, group_id) is None
        assert all(
            row.parent_id is None for row in await session.scalars(select(SceneObjectRecord))
        )
        raise ForcedFailure

    before_ungroup = await client.get(url)
    with monkeypatch.context() as patch:
        patch.setattr(repo, "ungroup", fail_after_removal)
        with pytest.raises(ForcedFailure):
            await client.post(group_url, headers={"If-Match": grouped.headers["etag"]})
    after_ungroup = await client.get(url)
    assert after_ungroup.json() == before_ungroup.json()
    assert after_ungroup.headers["etag"] == before_ungroup.headers["etag"]


async def test_group_helpers_share_caller_transaction_and_see_earlier_placements(scene):  # noqa: F811
    app, client, _, url = scene
    repo = app.state.scene_object_service.repository
    project_id = url.split("/")[-2]
    saved = await client.get(url)
    expected = int(saved.headers["etag"].strip('"'))
    async with repo.sessions.begin() as session:
        assert await lock_project_revision(session, project_id) == expected
        first = await repo.add(
            session,
            project_id,
            None,
            None,
            "Cube",
            None,
            {},
            primitive='{"type":"cube"}',
            refresh_bounds=False,
        )
        descendant = await repo.add(
            session,
            project_id,
            None,
            None,
            "Cube",
            first.id,
            {},
            primitive='{"type":"cube"}',
            refresh_bounds=False,
        )
        group = await repo.group(
            session,
            project_id,
            [descendant.id, first.id],
            group_id="10000000-1000-4000-8000-100000000000",
            refresh_bounds=False,
        )
        assert first.parent_id == group.id and descendant.parent_id == first.id
        assert (await session.get(ProjectRecord, project_id)).revision == expected
        assert await repo.ungroup(session, project_id, group.id) == []
        assert await advance_project_revision(session, project_id, expected) == expected + 1
    current = await client.get(url)
    assert int(current.headers["etag"].strip('"')) == expected + 1
    assert [(row["id"], row["parent_id"], row["group"]) for row in current.json()] == [
        (first.id, None, False),
        (descendant.id, first.id, False),
    ]


@pytest.mark.parametrize("ungroup", [False, True], ids=["group", "refuse-promotion"])
async def test_group_replay_guards_world_pose_in_caller_transaction(scene, ungroup):  # noqa: F811
    app, client, _, url = scene
    repo = app.state.scene_object_service.repository
    cube = {"primitive": '{"type":"cube"}'}

    async def place(x, parent=None):
        return (
            await mutate(client, url, data={**cube, "position": [x, 0, 0], "parent_id": parent})
        ).json()["id"]

    root = await place(1e16)
    peer = await place(0, root)
    branch = await place(-1e16, root)
    moved = await place(1, branch)
    before = await client.get(url)
    expected = int(before.headers["etag"].strip('"'))
    project_id = url.split("/")[-2]
    group_id = "10000000-1000-4000-8000-000000000431"

    async def replay():
        async with repo.sessions.begin() as session:
            assert await lock_project_revision(session, project_id) == expected
            # Model an earlier operation in the caller's transaction.
            (await session.get(SceneObjectRecord, peer)).name = "Earlier operation"
            await repo.group(
                session, project_id, [moved, peer], group_id=group_id, refresh_bounds=False
            )
            if ungroup:
                # The earlier group can preserve x=1 with its pivot. Promoting
                # directly into the root's frame cannot reproduce that origin.
                assert (await session.get(SceneObjectRecord, group_id)).position_x == -1e16
                await repo.ungroup(session, project_id, group_id, refresh_bounds=False)
            await advance_project_revision(session, project_id, expected)

    if ungroup:
        with pytest.raises(ValueError, match="world (transform|pose)"):
            await replay()
        after = await client.get(url)
        assert after.headers["etag"] == before.headers["etag"]
        assert after.json() == before.json()
    else:
        await replay()
        after = await client.get(url)
        assert int(after.headers["etag"].strip('"')) == expected + 1
        assert world_matrices(after.json())[moved][0, 3] == 1
        rows = {row["id"]: row for row in after.json()}
        assert rows[moved]["parent_id"] == group_id
        assert rows[peer]["name"] == "Earlier operation"


def test_group_pivot_fallback_at_depth_with_many_selected_ids():
    def node(id_, parent, x=0):
        return SceneGroupNode(
            id_, parent, (x, 0, 0), (0, 0, 0, 1), (1, 1, 1), None, True, False, True, True
        )

    # There is no API list maximum. Exercise 1,024 selected IDs and a chain
    # deeper than Python's default recursion limit, putting the blocker last.
    depth, count = 1100, 1024
    ancestors = [node("0", None, 1e16)] + [node(str(i), str(i - 1)) for i in range(1, depth)]
    root = ancestors[-1].id
    peers = [node(f"peer-{i}", root) for i in range(count - 1)]
    nodes = [*ancestors, *peers, node("branch", root, -1e16), node("member", "branch", 1)]
    ids = ["member", *(peer.id for peer in reversed(peers))]
    selection = scene_objects.SceneObjectGroupCreate(object_ids=ids)
    plan = plan_group(nodes, selection.object_ids)
    assert plan.parent_id == root and plan.position == (-1e16, 0, 0)
    assert [move.object_id for move in plan.members] == ids[::-1]
    assert all(move.position == (1e16, 0, 0) for move in plan.members[:-1])
    assert plan.members[-1].position == (1, 0, 0)


def test_group_prefers_exact_origins_over_admissible_roundoff():
    nodes = [
        SceneGroupNode(id_, None, (x, 0, 0), (0, 0, 0, 1), (1, 1, 1), None, True, False, True, True)
        for id_, x in (("first", 0.1), ("second", 0.009))
    ]
    plan = plan_group(nodes, ["second", "first"])
    assert plan.position == (0, 0, 0)
    assert tuple(move.position for move in plan.members) == tuple(node.position for node in nodes)


def test_group_can_refit_when_only_the_relative_intermediate_overflows():
    def node(id_, parent, xscale):
        return SceneGroupNode(
            id_,
            parent,
            (0, 0, 0),
            (0, 0, 0, 1),
            (xscale, 1, 1),
            None,
            visible=True,
            group=False,
            spatial=True,
            can_parent=True,
        )

    scene_nodes = [
        node("container", None, 1e-200),
        node("peer", "container", 1),
        node("large-1", "container", 1e200),
        node("large-2", "large-1", 1e200),
        node("selected", "large-2", 1e-200),
    ]
    plan = plan_group(scene_nodes, ["selected", "peer"])
    assert plan.parent_id == "container"
    move = next(move for move in plan.members if move.object_id == "selected")
    assert move.local_matrix[0] == pytest.approx(1e200)


def test_affine_validation_rejects_an_overflowing_inverse():
    matrix = [1e-308, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 4, 0, 0, 1]
    with pytest.raises(ValueError, match="inverse must be finite"):
        scene_objects.SceneObjectUpdate(local_matrix=matrix)
