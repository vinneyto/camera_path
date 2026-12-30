from pathlib import Path

from sqlalchemy import event
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)


def create_engine_and_session_factory(
    database_url: str,
) -> tuple[AsyncEngine, async_sessionmaker[AsyncSession]]:
    if database_url.startswith("sqlite+aiosqlite:///"):
        path = Path(database_url.removeprefix("sqlite+aiosqlite:///"))
        if str(path) != ":memory:":
            path.expanduser().parent.mkdir(parents=True, exist_ok=True)

    engine = create_async_engine(database_url)
    if database_url.startswith("sqlite+aiosqlite:"):
        database = engine.url.database
        mode = engine.url.query.get("mode")
        use_wal = database not in (None, "", ":memory:", "file::memory:") and mode not in (
            "memory",
            "ro",
        )

        @event.listens_for(engine.sync_engine, "connect")
        def configure_sqlite(dbapi_connection, _) -> None:
            cursor = dbapi_connection.cursor()
            try:
                cursor.execute("PRAGMA foreign_keys = ON")
                if use_wal:
                    # Snapshot reads used by the API must not hold up unrelated writes.
                    # WAL is persistent; do not try to switch modes on every new connection.
                    cursor.execute("PRAGMA journal_mode")
                    if cursor.fetchone()[0] != "wal":
                        cursor.execute("PRAGMA journal_mode=WAL")
                        if cursor.fetchone()[0] != "wal":
                            raise RuntimeError("Writable SQLite database must support WAL mode")
            finally:
                cursor.close()

    return engine, async_sessionmaker(engine, expire_on_commit=False)
