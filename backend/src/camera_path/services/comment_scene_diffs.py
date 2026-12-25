"""One editable proposal per active pin, with a terminal, exactly-once apply receipt."""

from typing import Annotated, Literal, overload

from fastapi import HTTPException
from pydantic import Field, TypeAdapter, ValidationError, model_validator
from sqlalchemy import or_, select, text
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from camera_path.persistence.comment_scene_diff import CommentSceneDiffRecord as Draft
from camera_path.persistence.marker_conversions import ArchivedCommentThreadRecord
from camera_path.persistence.project_bounds import refresh_project_bbox
from camera_path.persistence.records import CommentPinRecord, ProjectRecord, SceneObjectRecord
from camera_path.repositories import ProjectRepository
from camera_path.repositories.exceptions import (
    ProjectNotFoundError,
    ReferenceConflictError,
    RevisionConflictError,
)
from camera_path.services.comment_events import CommentEvent
from camera_path.services.comment_pins import scoped_pin
from camera_path.services.public_scene_preview import (
    PublicScenePreviewAsset,
    preview_asset,
    preview_file_matches,
    preview_references,
    ready_preview_files,
)
from camera_path.services.revisions import (
    advance_project_revision,
    lock_project_revision,
    require_project_revision,
)
from camera_path.services.scene_diff_operations import (
    NewPlacementId,
    SceneDiffCreateLight,
    SceneDiffCreateModel,
    SceneDiffDeleteLight,
    SceneDiffDeleteModel,
    SceneDiffExecutor,
    SceneDiffObject,
    SceneDiffOperation,
    SceneDiffSetSkybox,
    remove_unreferenced_placement,
)
from camera_path.services.scene_objects import SceneObjectService

MAX_DIFF_OPERATIONS = 64
Revision = Annotated[int, Field(ge=0, le=9_007_199_254_740_991, strict=True)]
SavedRevision = Annotated[Revision, Field(gt=0)]
OperationList = Annotated[
    list[SceneDiffOperation], Field(min_length=1, max_length=MAX_DIFF_OPERATIONS)
]
operation_list = TypeAdapter(OperationList)
new_placement_id = TypeAdapter(NewPlacementId)


class ReplaceCommentSceneDiff(SceneDiffObject):
    revision: Revision = Field(
        description="Expected proposal revision, or 0 to create the first draft."
    )
    operations: OperationList

    @model_validator(mode="after")
    def fresh_creation_ids_and_one_skybox(self):
        seen = set()
        skybox_seen = False
        for command in self.operations:
            if isinstance(command, SceneDiffSetSkybox):
                if skybox_seen:
                    raise ValueError("A proposal may set the skybox once")
                skybox_seen = True
            if (
                isinstance(command, (SceneDiffCreateModel, SceneDiffCreateLight))
                and command.object_id in seen
            ):
                raise ValueError("Create a placement before any other operation on its ID")
            seen.add(command.object_id)
        return self


class ApplyCommentSceneDiff(SceneDiffObject):
    revision: SavedRevision = Field(description="The exact reviewed proposal revision.")


class CommentSceneDiffReceipt(SceneDiffObject):
    revision: SavedRevision
    reviewed_scene_revision: Revision
    applied_scene_revision: Revision


class CommentSceneDiff(SceneDiffObject):
    state: Literal["none", "draft", "applied"]
    revision: Revision
    operations: list[SceneDiffOperation]
    receipt: CommentSceneDiffReceipt | None


class CommentSceneProposal(CommentSceneDiff):
    pin_id: str


class PendingCommentSceneDiffs(SceneDiffObject):
    scene_revision: Revision = Field(
        description="Canonical scene revision observed during discovery."
    )
    proposals: list[CommentSceneProposal]
    protected_object_ids: list[str] = Field(
        description="Project placement IDs that cannot be deleted by a proposal because a comment "
        "references them, including hidden pins and archived associations. "
        "No thread data is included."
    )


class PublicPendingScenePreviews(PendingCommentSceneDiffs):
    protected_object_ids: list[str] = Field(
        description="Only protected placement IDs targeted by a pending removal."
    )
    preview_assets: list[PublicScenePreviewAsset]


def receipt_for(row: Draft) -> CommentSceneDiffReceipt:
    return CommentSceneDiffReceipt(
        revision=row.revision,
        reviewed_scene_revision=row.reviewed_scene_revision,
        applied_scene_revision=row.applied_scene_revision,
    )


def present(row: Draft | None) -> CommentSceneDiff:
    if row is None:
        return CommentSceneDiff(state="none", revision=0, operations=[], receipt=None)
    if row.applied_scene_revision is not None:
        return CommentSceneDiff(
            state="applied", revision=row.revision, operations=[], receipt=receipt_for(row)
        )
    return CommentSceneDiff(
        state="draft",
        revision=row.revision,
        operations=operation_list.validate_python(row.operations),
        receipt=None,
    )


def check_apply_revision(
    row: Draft | None, revision: int, expected: int
) -> CommentSceneDiffReceipt | None:
    if row is None or row.revision != revision:
        raise RevisionConflictError("The reviewed proposal is not the current revision")
    if row.applied_scene_revision is not None:
        if row.reviewed_scene_revision != expected:
            raise RevisionConflictError(
                "This proposal was already applied with a different scene revision"
            )
        return receipt_for(row)
    return None


class CommentSceneDiffs:
    def __init__(self, scene: SceneObjectService) -> None:
        self.scene = scene
        self.sessions = scene.repository.sessions
        self.executor = SceneDiffExecutor(scene.repository)

    async def get(self, project_id: str, pin_id: str) -> CommentSceneDiff:
        async with self.sessions() as session:
            row, _ = await self._read(session, project_id, pin_id)
            return present(row)

    @overload
    async def list_pending(
        self, project_id: str, *, public: Literal[False] = False
    ) -> PendingCommentSceneDiffs: ...

    @overload
    async def list_pending(
        self, project_id: str, *, public: Literal[True]
    ) -> PublicPendingScenePreviews: ...

    async def list_pending(
        self, project_id: str, *, public: bool = False
    ) -> PendingCommentSceneDiffs:
        scoped = (
            select(Draft, CommentPinRecord.project_id)
            .join(CommentPinRecord, CommentPinRecord.id == Draft.pin_id)
            .where(
                CommentPinRecord.project_id == project_id,
                CommentPinRecord.suspended_by_anchor_id.is_(None),
                Draft.applied_scene_revision.is_(None),
            )
            .subquery()
        )
        pending = aliased(Draft, scoped)
        async with self.sessions() as session:
            # SQLite's driver doesn't automatically BEGIN on SELECT. Hold a read snapshot
            # across discovery and deletion guards, without taking the Apply writer lock.
            await session.execute(text("BEGIN"))
            rows = (
                await session.execute(
                    select(ProjectRecord.revision, pending)
                    .outerjoin(pending, scoped.c.project_id == ProjectRecord.id)
                    .where(ProjectRecord.id == project_id)
                    .where(
                        ProjectRecord.id.in_(ProjectRepository.publicly_readable_ids())
                        if public
                        else True
                    )
                    .order_by(pending.pin_id)
                )
            ).all()
            if not rows:
                raise ProjectNotFoundError(project_id)
            proposals = [
                CommentSceneProposal(
                    pin_id=row.pin_id,
                    state="draft",
                    revision=row.revision,
                    operations=operation_list.validate_python(row.operations),
                    receipt=None,
                )
                for _, row in rows
                if row is not None
            ]
            public_removals = (
                {
                    op.object_id
                    for proposal in proposals
                    for op in proposal.operations
                    if isinstance(op, (SceneDiffDeleteModel, SceneDiffDeleteLight))
                    or (isinstance(op, SceneDiffSetSkybox) and op.asset is None)
                }
                if public
                else None
            )
            protected = list(
                await session.scalars(
                    select(SceneObjectRecord.id)
                    .where(
                        SceneObjectRecord.project_id == project_id,
                        or_(
                            select(CommentPinRecord.scene_object_id)
                            .where(CommentPinRecord.scene_object_id == SceneObjectRecord.id)
                            .exists(),
                            select(ArchivedCommentThreadRecord.scene_object_id)
                            .where(
                                ArchivedCommentThreadRecord.scene_object_id == SceneObjectRecord.id
                            )
                            .exists(),
                        ),
                    )
                    .order_by(SceneObjectRecord.id)
                )
            )
            if public_removals is None:
                return PendingCommentSceneDiffs(
                    scene_revision=rows[0][0], proposals=proposals, protected_object_ids=protected
                )
            refs = [
                (proposal, pair, panorama)
                for proposal in proposals
                for pair, panorama in preview_references(proposal.operations)
            ]
            files = await ready_preview_files(session, (pair for _, pair, _ in refs))
            assets = {}
            for proposal, pair, panorama in refs:
                if pair in assets or not (file := files.get(pair)):
                    continue
                if preview_file_matches(file, panorama):
                    assets[pair] = preview_asset(
                        project_id, proposal.pin_id, proposal.revision, file
                    )
            return PublicPendingScenePreviews(
                scene_revision=rows[0][0],
                proposals=proposals,
                protected_object_ids=[obj for obj in protected if obj in public_removals],
                preview_assets=list(assets.values()),
            )

    async def read_public_preview_file(
        self, project_id: str, pin_id: str, revision: int, asset_id: str, file_id: str
    ):
        async with self.sessions() as session:
            # The current active draft and ready file must agree in the same read snapshot.
            await session.execute(text("BEGIN"))
            row, _ = await self._read(session, project_id, pin_id, public=True)
            if row is None or row.applied_scene_revision is not None or row.revision != revision:
                raise KeyError("Pending proposal not found")
            pair = (asset_id, file_id)
            formats = {
                panorama
                for ref, panorama in preview_references(
                    operation_list.validate_python(row.operations)
                )
                if ref == pair
            }
            if formats:
                file = (await ready_preview_files(session, [pair])).get(pair)
                if file is not None and any(preview_file_matches(file, mode) for mode in formats):
                    return file
            raise KeyError("Pending proposal file not found")

    @staticmethod
    async def _read(
        session: AsyncSession, project_id: str, pin_id: str, *, public: bool = False
    ) -> tuple[Draft | None, int]:
        # A single read keeps pin identity, proposal and canonical revision coherent.
        row = (
            await session.execute(
                select(Draft, ProjectRecord.revision)
                .select_from(CommentPinRecord)
                .join(ProjectRecord, ProjectRecord.id == CommentPinRecord.project_id)
                .outerjoin(Draft, Draft.pin_id == CommentPinRecord.id)
                .where(
                    CommentPinRecord.project_id == project_id,
                    CommentPinRecord.id == pin_id,
                    CommentPinRecord.suspended_by_anchor_id.is_(None),
                    ProjectRecord.id.in_(ProjectRepository.publicly_readable_ids())
                    if public
                    else True,
                )
            )
        ).one_or_none()
        if row is None:
            raise KeyError("Comment pin not found")
        return row[0], row[1]

    @staticmethod
    async def _lock(session: AsyncSession, project_id: str, pin_id: str) -> int:
        current = await lock_project_revision(session, project_id)
        if current is None:
            raise ProjectNotFoundError(project_id)
        await scoped_pin(session, project_id, pin_id)
        return current

    async def replace(
        self, project_id: str, pin_id: str, data: ReplaceCommentSceneDiff
    ) -> CommentSceneDiff:
        async with self.sessions.begin() as session:
            # The no-op revision lock serializes with Apply, pin deletion and conversion.
            # No scene operations, bounds changes or project revision advances run on this path.
            await self._lock(session, project_id, pin_id)
            row = await session.get(Draft, pin_id)
            revision = row.revision if row is not None else 0
            if data.revision != revision or (
                row is not None and row.applied_scene_revision is not None
            ):
                raise RevisionConflictError("The proposal changed or has already been applied")
            if row is None:
                row = Draft(pin_id=pin_id)
                session.add(row)
            row.revision = revision + 1
            row.operations = data.model_dump(mode="json", exclude_unset=True)["operations"]
            return present(row)

    async def apply(
        self, project_id: str, pin_id: str, expected: int, revision: int
    ) -> CommentSceneDiffReceipt:
        # Panorama verification can read storage. Never do it under the writer lock.
        # It is preflight only; the transaction rechecks the proposal, scene and file identity.
        async with self.sessions() as session:
            row, current = await self._read(session, project_id, pin_id)
            if receipt := check_apply_revision(row, revision, expected):
                return receipt
            require_project_revision(expected, current)
            skybox = next(
                (
                    op
                    for op in operation_list.validate_python(row.operations)
                    if isinstance(op, SceneDiffSetSkybox)
                ),
                None,
            )
        validated = None
        if skybox is not None and skybox.asset is not None:
            try:
                validated = await self.scene._validate_skybox(
                    skybox.asset.asset_id, skybox.asset.file_id
                )
            except KeyError as error:
                # Another identical Apply may have completed while preflight was
                # running. The locked check below must still recognize that receipt.
                validated = error
            except (ValueError, HTTPException) as error:
                validated = error

        async with self.sessions.begin() as session:
            current = await self._lock(session, project_id, pin_id)
            row = await session.get(Draft, pin_id)
            if receipt := check_apply_revision(row, revision, expected):
                return receipt
            require_project_revision(expected, current)
            operations = operation_list.validate_python(row.operations)
            bounds_dirty = False
            for index, op in enumerate(operations, 1):
                try:
                    if isinstance(op, SceneDiffSetSkybox):
                        await self._set_skybox(session, project_id, op, validated)
                    elif await self.executor.execute(session, project_id, op):
                        bounds_dirty = True
                except (KeyError, ReferenceConflictError) as error:
                    raise ReferenceConflictError(f"Operation {index}: {error.args[0]}") from error
                except ValueError as error:
                    raise HTTPException(422, f"Operation {index}: {error.args[0]}") from error
            if bounds_dirty:
                await refresh_project_bbox(session, project_id)
            applied = await advance_project_revision(session, project_id, expected)
            row.reviewed_scene_revision = expected
            row.applied_scene_revision = applied
            row.operations = []  # No persistent command history or undo payload.
            receipt = receipt_for(row)
        self.scene.events.publish_committed(CommentEvent.comment("updated", project_id, pin_id))
        return receipt

    async def _set_skybox(
        self, session, project_id: str, op: SceneDiffSetSkybox, validated
    ) -> None:
        target = await session.get(SceneObjectRecord, op.object_id, populate_existing=True)
        if target is not None and (target.project_id != project_id or not target.is_skybox):
            raise ReferenceConflictError("Scene object is not this project's skybox")
        repository = self.scene.repository
        if op.asset is None:
            if target is None:
                raise ReferenceConflictError("Skybox not found in this project")
            await remove_unreferenced_placement(session, repository, project_id, op.object_id)
            return
        if isinstance(validated, Exception):
            raise validated
        file_id = await self.scene._recheck_skybox(session, op.asset.asset_id, validated)
        if target is None:
            try:
                new_placement_id.validate_python(op.object_id)
            except ValidationError as error:
                raise ValueError("A new skybox requires a canonical UUIDv4 placement ID") from error
            await repository.add(
                session,
                project_id,
                op.asset.asset_id,
                file_id,
                "Skybox",
                None,
                {},
                skybox=True,
                placement_id=op.object_id,
                name="Skybox",
                visible=op.visible,
                refresh_bounds=False,
            )
        else:
            await repository.update(
                session,
                project_id,
                op.object_id,
                {"visible": op.visible},
                replacement=(op.asset.asset_id, file_id),
                refresh_bounds=False,
            )
