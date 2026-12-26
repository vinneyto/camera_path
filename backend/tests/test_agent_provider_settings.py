import asyncio
import json
from pathlib import Path

import pytest
from cryptography.fernet import Fernet
from pydantic import SecretStr
from test_comment_scene_diff_migration import migration_config

from alembic import command
from camera_path.config import Settings
from camera_path.hermes_comment_worker_setup import HermesCommentWorkerSetup
from camera_path.repositories import ProjectRepository
from camera_path.services import hermes_comment_dispatch
from camera_path.services.agent_provider_settings import (
    AgentProviderStore,
    AgentProviderTestRequest,
    AgentProviderUpdate,
    ProviderSettingsUnavailable,
)
from camera_path.services.hermes_comment_dispatch import HermesCommentDispatcher

DEFAULT, TERRA, LUNA = "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"
SAVED = "sk-cp-snapshot-initial-test"
NEW = "sk-cp-snapshot-replacement-test"


@pytest.fixture
async def stores(tmp_path):
    url = f"sqlite+aiosqlite:///{tmp_path / 'settings.sqlite3'}"
    repository = ProjectRepository(url)
    await repository.initialize()
    try:
        master = SecretStr(Fernet.generate_key().decode())
        yield url, repository.session_factory, master
    finally:
        await repository.close()


async def test_managed_mode_stays_bound_even_before_first_save(stores):
    _, sessions, master = stores
    no_master = AgentProviderStore(sessions, None)
    assert await no_master.snapshot_for_turn() is None
    assert not await no_master.uses_managed_settings()
    managed = AgentProviderStore(sessions, master)
    await managed.record_managed_mode()
    assert (await managed.get()).model == DEFAULT
    assert await no_master.uses_managed_settings()
    with pytest.raises(ProviderSettingsUnavailable):
        await no_master.snapshot_for_turn()
    invalid_master = AgentProviderStore(sessions, SecretStr("not-a-fernet-key"))
    assert await invalid_master.uses_managed_settings()
    with pytest.raises(ProviderSettingsUnavailable):
        await invalid_master.snapshot_for_turn()


async def test_snapshots_and_candidate_use_only_the_chosen_credential(
    stores, tmp_path, monkeypatch
):
    url, sessions, master = stores
    store = AgentProviderStore(sessions, master)
    await store.record_managed_mode()
    await store.update(AgentProviderUpdate(model=DEFAULT, api_key=SAVED))
    candidate = await store.snapshot_for_test(AgentProviderTestRequest(model=TERRA, api_key=NEW))
    assert candidate.api_key.get_secret_value() == NEW and candidate.model == TERRA
    existing = await store.snapshot_for_test(AgentProviderTestRequest(model=LUNA))
    assert existing.api_key.get_secret_value() == SAVED and existing.model == LUNA
    assert NEW not in repr(candidate)

    monkeypatch.setenv("CAMERA_PATH_HERMES_COMMENT_API_KEY", "legacy-ambient-test")
    monkeypatch.setenv("CAMERA_PATH_HERMES_COMMENT_MODEL", "legacy-model-test")
    monkeypatch.setenv("CAMERA_PATH_HERMES_COMMENT_SETTINGS_KEY", "master-ambient-test")
    runtime = tmp_path / "runtime"
    runtime.mkdir()
    worker = HermesCommentWorkerSetup(
        Settings(_env_file=None, hermes_comment_runtime_dir=runtime),
        store,
    )
    dispatcher = HermesCommentDispatcher(
        None,
        database_url=url,
        timeout_seconds=5,
        worker=worker,
        provider_store=store,
    )
    entered, release = asyncio.Event(), asyncio.Event()
    frames, snapshots = [], []
    snapshot = store.snapshot_for_turn

    async def count_snapshots():
        result = await snapshot()
        snapshots.append(result)
        return result

    async def run_peer(prepare, timeout, exchange):
        argv, env = prepare(Path("/job"), 4, 5, 6)
        assert argv[-1] == "--managed-provider" and timeout == 5
        assert not any(name.startswith("CAMERA_PATH_") for name in env)
        assert SAVED not in repr(argv) and NEW not in repr(argv)
        entered.set()
        await release.wait()

        class Pipe:
            def write(self, payload):
                frames.append(json.loads(payload))

            async def drain(self):
                pass

        return await exchange(None, Pipe())

    async def serve(*_):
        return "Finished fixture turn."

    monkeypatch.setattr(store, "snapshot_for_turn", count_snapshots)
    monkeypatch.setattr(hermes_comment_dispatch, "run_isolated_worker", run_peer)
    monkeypatch.setattr(dispatcher, "serve", serve)
    task = asyncio.create_task(dispatcher.run_worker(None))
    try:
        await asyncio.wait_for(entered.wait(), 2)
        await store.update(AgentProviderUpdate(model=TERRA, api_key=NEW))
    finally:
        release.set()
        assert await task == "Finished fixture turn."
    assert await dispatcher.run_worker(None) == "Finished fixture turn."
    assert frames == [{"model": DEFAULT, "api_key": SAVED}, {"model": TERRA, "api_key": NEW}]
    await store.update(AgentProviderUpdate(model=LUNA, api_key=None))
    assert await dispatcher.run_worker(None) is None
    dispatcher.provider_store = AgentProviderStore(sessions, None)
    assert await dispatcher.run_worker(None) is None
    assert len(frames) == 2 and len(snapshots) == 3


def test_provider_migration_is_linear_and_preserves_managed_mode(tmp_path, monkeypatch):
    import sqlite3
    from contextlib import closing

    from alembic.script import ScriptDirectory

    prior, changed = "20261226_0071", "20261226_0072"
    path = tmp_path / "migration.sqlite3"
    config = migration_config(monkeypatch, path)
    assert ScriptDirectory.from_config(config).get_heads() == [changed]
    command.upgrade(config, prior)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("INSERT INTO projects (id,name,revision) VALUES ('p','Ordinary project',4)")
    command.upgrade(config, changed)
    command.downgrade(config, prior)
    command.upgrade(config, changed)
    with closing(sqlite3.connect(path)) as db, db:
        assert db.execute("SELECT id, revision FROM projects").fetchall() == [("p", 4)]
        with pytest.raises(sqlite3.IntegrityError):
            db.execute("INSERT INTO hermes_comment_provider_settings VALUES (2,?)", (DEFAULT,))
        db.execute("INSERT INTO hermes_comment_provider_settings VALUES (1,?)", (DEFAULT,))
    with pytest.raises(RuntimeError, match="Refusing to erase managed Hermes comment provider"):
        command.downgrade(config, prior)
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == (changed,)
        assert db.execute("SELECT model FROM hermes_comment_provider_settings").fetchall() == [
            (DEFAULT,)
        ]
