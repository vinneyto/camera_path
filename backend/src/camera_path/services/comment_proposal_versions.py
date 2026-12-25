"""Read and explicitly apply an exact immutable conversation proposal."""

from typing import Annotated, Literal

from pydantic import Field
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.persistence.comment_proposals import CommentProposalApplyRecord as Applied
from camera_path.persistence.comment_proposals import CommentProposalVersionRecord as Version
from camera_path.persistence.marker_conversions import ArchivedCommentThreadRecord
from camera_path.persistence.project_bounds import refresh_project_bbox
from camera_path.persistence.records import CommentPinRecord, ProjectRecord
from camera_path.repositories.exceptions import (
    ProjectNotFoundError,
    ReferenceConflictError,
    RevisionConflictError,
)
from camera_path.services.comment_events import CommentEvent
from camera_path.services.comment_pins import scoped_pin
from camera_path.services.comment_proposal_graph import (
    PlacementGraph,
    deletion_targets,
    fingerprint,
    load_placement_graph,
)
from camera_path.services.comment_scene_diffs import (
    OperationList,
    Revision,
    SavedRevision,
    operation_list,
)
from camera_path.services.revisions import advance_project_revision, lock_project_revision
from camera_path.services.scene_diff_operations import (
    SceneDiffAsset,
    SceneDiffExecutor,
    SceneDiffObject,
)
from camera_path.services.scene_objects import SceneObjectService

ReviewToken = Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]


class ApplyCommentProposalVersion(SceneDiffObject):
    review_token: ReviewToken = Field(description="Review token from this exact pending version.")


class CommentProposalVersionReceipt(SceneDiffObject):
    version_id: str
    applied_scene_revision: SavedRevision


class CommentProposalVersion(SceneDiffObject):
    version_id: str
    message_id: str
    number: SavedRevision
    base_scene_revision: Revision
    summary: str
    operations: OperationList
    asset_files: list[SceneDiffAsset]
    state: Literal["pending", "conflict", "applied"]
    review_token: ReviewToken | None
    receipt: CommentProposalVersionReceipt | None


class CommentProposalVersionRead(SceneDiffObject):
    scene_revision: Revision
    version: CommentProposalVersion


class CommentProposalVersionsRead(SceneDiffObject):
    scene_revision: Revision
    versions: list[CommentProposalVersion]


def _review_token(row: Version) -> str:
    # This is an exact review precondition, not an authentication credential.
    return fingerprint(["comment-proposal-review/v1", row.version_id, row.dependency_fingerprint])


def _receipt(row: Applied) -> CommentProposalVersionReceipt:
    return CommentProposalVersionReceipt(
        version_id=row.version_id, applied_scene_revision=row.applied_scene_revision
    )


async def _protected_targets(session: AsyncSession, targets: set[str]) -> set[str]:
    if not targets:
        return set()
    return {
        object_id
        for table in (CommentPinRecord, ArchivedCommentThreadRecord)
        for object_id in await session.scalars(
            select(table.scene_object_id).where(table.scene_object_id.in_(targets)).distinct()
        )
    }


def _compatible(row: Version, operations, graph: PlacementGraph, protected: set[str]) -> bool:
    if deletion_targets(operations) & protected:
        return False
    dependencies = graph.dependencies(operations)
    return dependencies is not None and dependencies[0] == row.dependency_fingerprint


def _stored_operations(row: Version):
    # The immutable JSON is canonicalized at publication. Rebuild the typed
    # operations for compatibility checks and execution without normalizing again.
    return operation_list.validate_python(
        row.operations, context={"stored_proposal_operations": True}
    )


def _present(row: Version, applied: Applied | None, operations, graph, protected):
    compatible = applied is None and _compatible(row, operations, graph, protected)
    return CommentProposalVersion(
        version_id=row.version_id,
        message_id=row.version_id,
        number=row.number,
        base_scene_revision=row.base_scene_revision,
        summary=row.summary,
        operations=operations,
        asset_files=row.asset_files,
        state="applied" if applied else "pending" if compatible else "conflict",
        review_token=_review_token(row) if compatible else None,
        receipt=_receipt(applied) if applied else None,
    )


class CommentProposalVersions:
    def __init__(self, scene: SceneObjectService):
        self.sessions = scene.repository.sessions
        self.events = scene.events
        self.executor = SceneDiffExecutor(scene.repository)

    async def _read(
        self, project_id: str, pin_id: str, version_id: str | None = None
    ) -> tuple[int, list[CommentProposalVersion]]:
        async with self.sessions() as session:
            # Keep current canonical state, version selection and protected references coherent.
            await session.execute(text("BEGIN"))
            revision = await session.scalar(
                select(ProjectRecord.revision).where(ProjectRecord.id == project_id)
            )
            if revision is None:
                raise ProjectNotFoundError(project_id)
            await scoped_pin(session, project_id, pin_id)
            query = (
                select(Version, Applied)
                .outerjoin(Applied, Applied.version_id == Version.version_id)
                .where(Version.pin_id == pin_id)
                .order_by(Version.number)
            )
            if version_id is not None:
                query = query.where(Version.version_id == version_id)
            rows = [
                (version, applied, _stored_operations(version))
                for version, applied in await session.execute(query)
            ]
            if version_id is not None and not rows:
                raise KeyError(version_id)
            graph = None
            protected: set[str] = set()
            if any(applied is None for _, applied, _ in rows):
                graph = await load_placement_graph(session, project_id)
                deletions = {
                    target
                    for _, applied, ops in rows
                    if applied is None
                    for target in deletion_targets(ops)
                }
                protected = await _protected_targets(session, deletions)
            return revision, [
                _present(row, applied, ops, graph, protected) for row, applied, ops in rows
            ]

    async def list(self, project_id: str, pin_id: str) -> CommentProposalVersionsRead:
        revision, versions = await self._read(project_id, pin_id)
        return CommentProposalVersionsRead(scene_revision=revision, versions=versions)

    async def get(
        self, project_id: str, pin_id: str, version_id: str
    ) -> CommentProposalVersionRead:
        revision, (version,) = await self._read(project_id, pin_id, version_id)
        return CommentProposalVersionRead(scene_revision=revision, version=version)

    async def apply(
        self, project_id: str, pin_id: str, version_id: str, review_token: str
    ) -> CommentProposalVersionReceipt:
        async with self.sessions.begin() as session:
            current = await lock_project_revision(session, project_id)
            if current is None:
                raise ProjectNotFoundError(project_id)
            await scoped_pin(session, project_id, pin_id)
            row = await session.scalar(
                select(Version).where(Version.version_id == version_id, Version.pin_id == pin_id)
            )
            if row is None:
                raise KeyError(version_id)
            if _review_token(row) != review_token:
                raise RevisionConflictError("The review does not belong to this exact version")
            if applied := await session.get(Applied, row.version_id):
                return _receipt(applied)
            operations = _stored_operations(row)
            graph = await load_placement_graph(session, project_id)
            protected = await _protected_targets(session, deletion_targets(operations))
            if not _compatible(row, operations, graph, protected):
                raise RevisionConflictError("The saved scene no longer matches this proposal")
            bounds_dirty = False
            for index, op in enumerate(operations, 1):
                try:
                    bounds_dirty |= await self.executor.execute(session, project_id, op)
                except (KeyError, ValueError, ReferenceConflictError) as error:
                    raise ReferenceConflictError(
                        f"Operation {index} is incompatible with the saved scene"
                    ) from error
            if bounds_dirty:
                await refresh_project_bbox(session, project_id)
            revision = await advance_project_revision(session, project_id, current)
            applied = Applied(version_id=row.version_id, applied_scene_revision=revision)
            session.add(applied)
            receipt = _receipt(applied)
        self.events.publish_committed(CommentEvent.comment("updated", project_id, pin_id))
        return receipt
