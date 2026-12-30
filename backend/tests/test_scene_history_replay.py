"""Deterministic checks of the locked replay path with ordinary authorized actors."""

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select
from test_auth import auth_app, sign_in  # noqa: F401

from camera_path.persistence.scene_edit_history import SceneEditHistoryRecord
from camera_path.services import scene_history
from camera_path.services.revisions import advance_project_revision

BOX = {"primitive": '{"type":"cube"}'}


@pytest.fixture
async def history(auth_app):  # noqa: F811
    async with AsyncClient(transport=ASGITransport(app=auth_app), base_url="http://test") as client:
        token = await sign_in(client)
        client.headers["Authorization"] = f"Bearer {token}"
        created = await client.post("/api/v1/projects", json={"name": "History"})
        assert created.status_code == 201
        project = f"/api/v1/projects/{created.json()['id']}"
        yield client, project, token


async def mutate(client, project, method, suffix, *, body=None, actor=None, status=200):
    revision = (await client.get(project)).headers["etag"]
    response = await client.request(
        method,
        project + suffix,
        headers={"If-Match": revision, **({"Authorization": f"Bearer {actor}"} if actor else {})},
        json=body,
    )
    assert response.status_code == status, response.text
    return response


async def replay(client, project, direction, *, actor=None, status=200):
    stack = (await client.get(project + "/scene-history")).json()
    return await mutate(
        client,
        project,
        "POST",
        "/scene-history/replay",
        status=status,
        actor=actor,
        body={"direction": direction, "entry_id": stack[direction][0]["id"]},
    )


async def test_history_preserves_independent_placement_appends(auth_app, history):  # noqa: F811
    client, project, _ = history
    first = (await mutate(client, project, "POST", "/scene-objects", body=BOX, status=201)).json()
    project_id = project.rsplit("/", 1)[1]
    repository = auth_app.state.scene_object_service.repository
    # An independent scene writer goes through the normal lock and allocator,
    # but does not publish an edit to this browser editor's history stack.
    async with repository.sessions.begin() as session:
        await advance_project_revision(session, project_id, 1)
        for name in ("Second", "Third"):
            await repository.add(session, project_id, None, None, name, None, {}, **BOX, name=name)
    before = (await client.get(project + "/scene-objects")).json()
    await replay(client, project, "undo")
    remaining = (await client.get(project + "/scene-objects")).json()
    assert remaining == [{**row, "sort_order": index} for index, row in enumerate(before[1:])]
    await replay(client, project, "redo")
    restored = (await client.get(project + "/scene-objects")).json()
    assert restored == before and restored[0]["id"] == first["id"]


async def test_history_never_moves_an_independent_replacement(auth_app, history):  # noqa: F811
    client, project, _ = history
    obj = (await mutate(client, project, "POST", "/scene-objects", body=BOX, status=201)).json()
    suffix = f"/scene-objects/{obj['id']}"
    await mutate(client, project, "PATCH", suffix, body={"position": [2, 0, 0]})
    project_id = project.rsplit("/", 1)[1]
    repository = auth_app.state.scene_object_service.repository
    async with repository.sessions.begin() as session:
        await advance_project_revision(session, project_id, 2)
        await repository.remove(session, project_id, obj["id"])
        await repository.add(
            session,
            project_id,
            None,
            None,
            obj["name"],
            None,
            {"position": [2, 0, 0]},
            **BOX,
            name=obj["name"],
            placement_id=obj["id"],
        )
    before = (await client.get(project + "/scene-history")).json()
    scene = (await client.get(project + "/scene-objects")).json()
    await replay(client, project, "undo", status=409)
    assert (await client.get(project + "/scene-history")).json() == before
    assert (await client.get(project + "/scene-objects")).json() == scene


async def test_history_refuses_legacy_placement_steps_without_lifetimes(auth_app, history):  # noqa: F811
    client, project, _ = history
    obj = (await mutate(client, project, "POST", "/scene-objects", body=BOX, status=201)).json()
    await mutate(
        client, project, "PATCH", f"/scene-objects/{obj['id']}", body={"position": [2, 0, 0]}
    )
    await replay(client, project, "undo")
    project_id = project.rsplit("/", 1)[1]
    repository = auth_app.state.scene_object_service.repository
    async with repository.sessions.begin() as session:
        entries = await session.scalars(
            select(SceneEditHistoryRecord).where(SceneEditHistoryRecord.project_id == project_id)
        )
        for entry in entries:
            old_operations = []
            for operation in entry.operations:
                old = {key: operation[key] for key in ("table", "key", "before", "after")}
                for side in ("before", "after"):
                    if old[side] is not None:
                        old[side] = {
                            key: val for key, val in old[side].items() if key != "incarnation"
                        }
                old_operations.append(old)
            entry.operations = old_operations

    stack = (await client.get(project + "/scene-history")).json()
    placements = await client.get(project + "/scene-objects")
    for direction in ("undo", "redo"):
        response = await replay(client, project, direction, status=409)
        assert response.json()["detail"] == "The placement lifetime is unknown"
        assert (await client.get(project + "/scene-history")).json() == stack
        current = await client.get(project + "/scene-objects")
        assert current.headers["etag"] == placements.headers["etag"]
        assert current.json() == placements.json()


@pytest.mark.parametrize("credential", ["editor", "agent-rotated", "agent-grant-removed"])
async def test_replay_rechecks_credentials_after_waiting_for_writer(
    auth_app,  # noqa: F811
    history,
    monkeypatch,
    credential,
):
    client, project, token = history
    await mutate(client, project, "POST", "/scene-objects", body=BOX, status=201)
    keys = auth_app.state.api_key_service
    uid = 2345
    actor = (
        None
        if credential == "editor"
        else await keys.issue_local_agent(uid, allow_destructive=True)
    )
    lock = scene_history.lock_project_revision

    async def lock_after_credential_change(session, project_id):
        if credential == "editor":
            await auth_app.state.auth_service.logout(token)
        elif credential == "agent-rotated":
            await keys.issue_local_agent(uid, allow_destructive=True)
        else:
            await keys.remove_local_agent_destructive_permission(uid)
        return await lock(session, project_id)

    before = (await client.get(project + "/scene-history")).json()
    scene = (await client.get(project + "/scene-objects")).json()
    monkeypatch.setattr(scene_history, "lock_project_revision", lock_after_credential_change)
    await replay(
        client,
        project,
        "undo",
        actor=actor,
        status=403 if credential == "agent-grant-removed" else 401,
    )
    if credential == "editor":
        client.headers["Authorization"] = f"Bearer {await sign_in(client)}"
    assert (await client.get(project + "/scene-history")).json() == before
    assert (await client.get(project + "/scene-objects")).json() == scene
