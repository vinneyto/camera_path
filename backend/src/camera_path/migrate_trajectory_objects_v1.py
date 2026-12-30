"""Offline v1 migration. Run after the schema upgrade; dry run opens SQLite read-only."""

from __future__ import annotations

import argparse
import asyncio
import json
from pathlib import Path
from urllib.parse import quote
from uuid import NAMESPACE_URL, uuid5

from sqlalchemy import select, text

from camera_path.models.project import Project
from camera_path.models.trajectory_object import BezierControls, TrajectoryObject
from camera_path.persistence.records import ProjectRecord
from camera_path.repositories.project import ProjectRepository
from camera_path.services.revisions import advance_project_revision
from camera_path.services.trajectory import validate_trajectory_references
from camera_path.trajectory.compiler import compile_project


def plan_conversion(project: Project) -> TrajectoryObject | None:
    if not project.segments:
        return None
    object_id = str(uuid5(NAMESPACE_URL, f"camera-path:trajectory:v1:{project.id}"))
    existing = next((curve for curve in project.trajectory_objects if curve.id == object_id), None)
    if existing:
        if existing.legacy_source and existing.legacy_source.get("migration") == 1:
            return None
        raise ValueError("Stable migration ID already belongs to an authored trajectory")
    before = compile_project(project)
    if not before.position_segments:
        raise ValueError("Legacy trajectory does not compile to a curve")
    curve = TrajectoryObject(
        id=object_id,
        name="Legacy trajectory",
        segments=[
            BezierControls(p0=item.p0, p1=item.p1, p2=item.p2, p3=item.p3)
            for item in before.position_segments
        ],
        legacy_source={
            "migration": 1,
            "segments": [segment.model_dump(mode="json") for segment in project.segments],
            "anchors": {
                key: anchor.model_dump(mode="json") for key, anchor in project.anchors.items()
            },
        },
    )
    candidate = project.model_copy(
        update={"trajectory_objects": [*project.trajectory_objects, curve]}
    )
    validate_trajectory_references(
        candidate.timeline, {item.id for item in candidate.trajectory_objects}
    )
    after = compile_project(candidate)
    excluded = {"trajectory_objects"}
    if before.model_dump(exclude=excluded) != after.model_dump(exclude=excluded):
        raise ValueError("Conversion would alter legacy playback")
    return curve


async def migrate(database: Path, project_id: str | None, *, apply: bool) -> dict[str, list]:
    # Do not initialize/create tables: the caller must have completed the schema upgrade.
    path = database.resolve(strict=True)
    database_url = (
        f"sqlite+aiosqlite:///{path}"
        if apply
        else f"sqlite+aiosqlite:///file:{quote(str(path), safe='/')}?mode=ro&uri=true"
    )
    repository = ProjectRepository(database_url)
    report: dict[str, list] = {"migrated": [], "skipped": [], "failed": []}
    try:
        async with repository.session_factory() as session:
            query = select(ProjectRecord.id).order_by(ProjectRecord.id)
            if project_id:
                query = query.where(ProjectRecord.id == project_id)
            ids = list((await session.scalars(query)).all())
        if project_id and not ids:
            report["failed"].append({"project_id": project_id, "error": "Project not found"})
        for item in ids:
            try:
                async with repository.session_factory.begin() as session:
                    await session.execute(text("BEGIN"))
                    project = await repository._load(session, item, include_chat=False)
                    curve = plan_conversion(project)
                    if curve is None:
                        report["skipped"].append(item)
                        continue
                    if apply:
                        await advance_project_revision(session, item, project.revision)
                        record = await session.get(ProjectRecord, item)
                        record.trajectory_objects = [
                            value.model_dump(mode="json")
                            for value in [*project.trajectory_objects, curve]
                        ]
                report["migrated"].append({"project_id": item, "trajectory_id": curve.id})
            except Exception as exc:
                report["failed"].append({"project_id": item, "error": str(exc)})
    finally:
        await repository.close()
    return report


def run() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", type=Path, required=True)
    parser.add_argument("--project")
    parser.add_argument("--apply", action="store_true", help="Write changes; default is read-only")
    args = parser.parse_args()
    report = asyncio.run(migrate(args.database, args.project, apply=args.apply))
    print(json.dumps({"dry_run": not args.apply, **report}, indent=2))
    if report["failed"]:
        raise SystemExit(1)


if __name__ == "__main__":
    run()
