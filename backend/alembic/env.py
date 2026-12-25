from __future__ import annotations

import asyncio
from logging.config import fileConfig

from sqlalchemy import pool
from sqlalchemy.ext.asyncio import async_engine_from_config

from alembic import context
from camera_path.config import settings
from camera_path.persistence import api_keys as _api_keys  # noqa: F401
from camera_path.persistence import cli_auth as _cli_auth  # noqa: F401
from camera_path.persistence import comment_annotations as _comment_annotations  # noqa: F401
from camera_path.persistence import comment_files as _comment_files  # noqa: F401
from camera_path.persistence import comment_scene_diff as _comment_scene_diff  # noqa: F401
from camera_path.persistence import comment_threads as _comment_threads  # noqa: F401
from camera_path.persistence import hermes_comment_jobs as _hermes_comment_jobs  # noqa: F401
from camera_path.persistence import inference_attempt as _inference_attempt  # noqa: F401
from camera_path.persistence import inference_upload as _inference_upload  # noqa: F401
from camera_path.persistence import marker_conversions as _marker_conversions  # noqa: F401
from camera_path.persistence.records import Base

config = context.config
config.set_main_option("sqlalchemy.url", settings.database_url)

if config.config_file_name is not None:
    fileConfig(config.config_file_name)

target_metadata = Base.metadata


def run_migrations_offline() -> None:
    context.configure(
        url=config.get_main_option("sqlalchemy.url"),
        target_metadata=target_metadata,
        literal_binds=True,
        dialect_opts={"paramstyle": "named"},
    )
    with context.begin_transaction():
        context.run_migrations()


def do_run_migrations(connection) -> None:
    context.configure(connection=connection, target_metadata=target_metadata)
    with context.begin_transaction():
        context.run_migrations()


async def run_async_migrations() -> None:
    connectable = async_engine_from_config(
        config.get_section(config.config_ini_section, {}),
        prefix="sqlalchemy.",
        poolclass=pool.NullPool,
    )
    async with connectable.connect() as connection:
        await connection.run_sync(do_run_migrations)
    await connectable.dispose()


if context.is_offline_mode():
    run_migrations_offline()
else:
    asyncio.run(run_async_migrations())
