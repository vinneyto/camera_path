"""Fault injection at the scoped GLB publication/storage boundary."""

import asyncio
from threading import Event
from uuid import uuid4

import pytest
from test_glb import library_app, stage_upload, textured_glb  # noqa: F401
from test_scene_objects import mutate

from camera_path.persistence.records import LibraryAssetFileRecord
from camera_path.services.glb_decomposition import MAX_SOURCE_BYTES


@pytest.fixture
async def proposed_glb(library_app):  # noqa: F811
    settings, client = library_app
    asset = await stage_upload(
        client,
        textured_glb(
            {
                "scenes": [{"nodes": [0, 2]}],
                "nodes": [{"children": [1]}, {"mesh": 0}, {"mesh": 0, "translation": [2, 0, 0]}],
            }
        ),
    )
    library = "/api/v1/library"
    ready = await client.post(f"{library}/{asset['id']}/complete")
    assert ready.status_code == 200, ready.text
    project = await client.post("/api/v1/projects", json={"name": "Proposal"})
    assert project.status_code == 201, project.text
    root = "/api/v1/projects/" + project.json()["id"]
    objects = root + "/scene-objects"
    placed = await mutate(client, objects, data={"library_asset_id": asset["id"]})
    thread = await mutate(
        client,
        root + "/comment-pins/thread",
        data={
            "text": "Decompose",
            "client_message_id": str(uuid4()),
            "position": [0, 0, 0],
        },
    )
    path = root + "/comment-pins/" + thread.json()["pin"]["id"] + "/thread/scene-diff"
    request = {
        "revision": 0,
        "operations": [{"op": "decompose_glb", "object_id": placed.json()["id"]}],
    }
    return settings, client, asset, library, objects, path, request


def files(settings):
    return {path for path in settings.library_directory.rglob("*") if path.is_file()}


async def assert_rolled_back(client, library, objects, path, before, catalog):
    actual = await client.get(objects)
    assert actual.content == before.content and actual.headers["etag"] == before.headers["etag"]
    assert (await client.get(path)).json()["state"] == "none"
    assert (await client.get(library)).json() == catalog
    guest = objects.removesuffix("/scene-objects") + "/public-comment-scene-diffs"
    assert (await client.get(guest)).json()["preview_assets"] == []


async def test_failure_after_first_part_write_never_publishes_any_file(proposed_glb, monkeypatch):
    settings, client, _, library, objects, path, request = proposed_glb
    storage = client._transport.app.state.comment_scene_diffs.scene.storage
    write = storage.write_import_object
    attempts = []

    def fail_second(key, stream, owner):
        attempts.append(key)
        if len(attempts) == 2:
            raise OSError("Injected second-part upload failure")
        write(key, stream, owner)

    before, catalog, owned = (
        await client.get(objects),
        (await client.get(library)).json(),
        files(settings),
    )
    monkeypatch.setattr(storage, "write_import_object", fail_second)
    result = await client.put(path, json=request)
    assert result.status_code == 503, result.text
    assert len(attempts) == 2
    await assert_rolled_back(client, library, objects, path, before, catalog)
    assert files(settings) == owned


async def test_oversized_source_is_rejected_before_opening_storage(proposed_glb, monkeypatch):
    _, client, asset, library, objects, path, request = proposed_glb
    app = client._transport.app
    async with app.state.project_repository.session_factory.begin() as session:
        row = await session.get(LibraryAssetFileRecord, (asset["id"], asset["primary_file_id"]))
        row.size_bytes = MAX_SOURCE_BYTES + 1
    before, catalog = await client.get(objects), (await client.get(library)).json()
    storage = app.state.comment_scene_diffs.scene.storage

    def forbidden(*args):
        raise AssertionError("Over-budget source must not open storage")

    monkeypatch.setattr(storage, "open_reader", forbidden)
    result = await client.put(path, json=request)
    assert result.status_code == 409 and "byte limit" in result.json()["detail"]
    await assert_rolled_back(client, library, objects, path, before, catalog)


async def test_source_stage_does_not_hold_writer_and_atomic_conflict_cleans_bytes(
    proposed_glb, monkeypatch
):
    settings, client, _, library, objects, path, request = proposed_glb
    storage = client._transport.app.state.comment_scene_diffs.scene.storage
    write = storage.write_import_object
    started, release = Event(), Event()
    owned = files(settings)
    catalog = (await client.get(library)).json()

    def held(key, stream, owner):
        if not started.is_set():
            write(key, stream, owner)
            started.set()
            assert release.wait(10)
        else:
            write(key, stream, owner)

    monkeypatch.setattr(storage, "write_import_object", held)
    publishing = asyncio.create_task(client.put(path, json=request))
    try:
        assert await asyncio.to_thread(started.wait, 10)
        assert (await client.get(library)).json() == catalog
        placement = f"{objects}/{request['operations'][0]['object_id']}"
        await asyncio.wait_for(mutate(client, placement, "PATCH", {"position": [4, 5, 6]}, 200), 3)
        intervening = await client.get(objects)
    finally:
        release.set()
        rejected = await publishing
    assert rejected.status_code == 409 and "changed during" in rejected.json()["detail"]
    await assert_rolled_back(client, library, objects, path, intervening, catalog)
    assert files(settings) == owned
