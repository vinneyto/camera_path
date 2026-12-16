"""Opt-in reconstruction of a single missing Library file box from stored bytes."""

import argparse
import asyncio

from sqlalchemy import select, text, update

from camera_path.composition import make_library_storage
from camera_path.config import settings
from camera_path.persistence.database import create_engine_and_session_factory
from camera_path.persistence.project_bounds import refresh_project_bbox
from camera_path.persistence.records import (
    LibraryAssetFileRecord,
    LibraryAssetRecord,
    ProjectRecord,
    SceneObjectRecord,
)
from camera_path.services.io import blocking_io
from camera_path.services.model_file_bounds import BOUNDED_FORMATS, read_model_file_bounds


async def backfill_file_bounds(sessions, storage, asset_id: str, file_id: str) -> bool:
    files = LibraryAssetFileRecord
    # Read a snapshot of the immutable key before opening storage. The update below
    # checks the same identity and ready/null state again under the writer lock.
    candidates = (
        select(files.object_key, files.format, files.size_bytes, files.sha256)
        .join(LibraryAssetRecord, LibraryAssetRecord.id == files.asset_id)
        .where(
            files.asset_id == asset_id,
            files.id == file_id,
            files.bbox.is_(None),
            files.format.in_(BOUNDED_FORMATS),
            LibraryAssetRecord.status == "ready",
        )
    )
    async with sessions() as session:
        snapshot = (await session.execute(candidates)).one_or_none()
    if snapshot is None:
        return False
    key, fmt, size, _ = snapshot
    bbox = await blocking_io(lambda: read_model_file_bounds(storage, key, fmt, size))
    if bbox is None:
        return False

    async with sessions.begin() as session:
        await session.execute(text("BEGIN IMMEDIATE"))
        if (await session.execute(candidates)).one_or_none() != snapshot:
            return False
        await session.execute(
            update(files)
            .where(files.asset_id == asset_id, files.id == file_id)
            .values(bbox=bbox.model_dump(mode="json"))
        )
        placements = select(SceneObjectRecord.project_id).where(
            SceneObjectRecord.library_asset_id == asset_id,
            SceneObjectRecord.library_asset_file_id == file_id,
        )
        projects = await session.execute(
            select(ProjectRecord.id, ProjectRecord.bbox).where(ProjectRecord.id.in_(placements))
        )
        for project_id, previous in projects:
            await refresh_project_bbox(session, project_id)
            current = await session.scalar(
                select(ProjectRecord.bbox).where(ProjectRecord.id == project_id)
            )
            if current != previous:
                await session.execute(
                    update(ProjectRecord)
                    .where(ProjectRecord.id == project_id)
                    .values(revision=ProjectRecord.revision + 1)
                )
    return True


async def _run(asset_id: str, file_id: str) -> bool:
    storage = make_library_storage(settings)
    engine, sessions = create_engine_and_session_factory(settings.database_url)
    try:
        return await backfill_file_bounds(sessions, storage, asset_id, file_id)
    finally:
        await engine.dispose()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("asset_id")
    parser.add_argument("file_id")
    args = parser.parse_args()
    changed = asyncio.run(_run(args.asset_id, args.file_id))
    print(
        "Bounds persisted." if changed else "No change: no reliable missing bounds for this file."
    )


if __name__ == "__main__":
    main()
