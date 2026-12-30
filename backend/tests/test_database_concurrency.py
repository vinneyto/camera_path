"""SQLite readers must not block unrelated API writes while holding a snapshot."""

from conftest import create_editor_app
from httpx import ASGITransport, AsyncClient
from sqlalchemy import text

from camera_path.config import Settings
from camera_path.repositories import ProjectRepository


async def test_project_creation_commits_while_a_reader_holds_a_snapshot(tmp_path):
    repository = ProjectRepository(f"sqlite+aiosqlite:///{tmp_path / 'projects.sqlite3'}")
    try:
        await repository.initialize()
        app = create_editor_app(Settings(_env_file=None), repository)
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            first = await client.post("/api/v1/projects", json={"name": "First"})
            assert first.status_code == 201

            async with repository.engine.connect() as reader:
                # The timeline and scene review services use explicit read transactions
                # to pair the returned resource data with its revision.
                await reader.execute(text("BEGIN"))
                assert await reader.scalar(text("SELECT count(*) FROM projects")) == 1
                second = await client.post("/api/v1/projects", json={"name": "Second"})
                assert second.status_code == 201
                # The writer committed without weakening the reader's snapshot.
                assert await reader.scalar(text("SELECT count(*) FROM projects")) == 1
                await reader.rollback()
                assert await reader.scalar(text("SELECT count(*) FROM projects")) == 2
                assert await reader.scalar(text("PRAGMA journal_mode")) == "wal"
                assert await reader.scalar(text("PRAGMA foreign_keys")) == 1
    finally:
        await repository.close()


async def test_in_memory_database_keeps_its_journal_and_foreign_keys():
    repository = ProjectRepository("sqlite+aiosqlite:///:memory:")
    try:
        await repository.initialize()
        async with repository.engine.connect() as connection:
            assert await connection.scalar(text("PRAGMA journal_mode")) == "memory"
            assert await connection.scalar(text("PRAGMA foreign_keys")) == 1
    finally:
        await repository.close()
