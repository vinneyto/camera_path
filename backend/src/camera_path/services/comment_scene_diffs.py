"""Project-owned proposals with peer comment pins and an exactly-once Apply receipt."""

from collections.abc import Iterable
from contextlib import asynccontextmanager
from typing import Annotated, Literal, overload

from fastapi import HTTPException
from pydantic import Field, StringConstraints, TypeAdapter, ValidationError, model_validator
from sqlalchemy import func, or_, select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from camera_path.models import new_id
from camera_path.persistence.comment_scene_diff import SceneProposalRecord as Draft
from camera_path.persistence.marker_conversions import ArchivedCommentThreadRecord
from camera_path.persistence.project_bounds import refresh_project_bbox
from camera_path.persistence.records import (
    CommentPinRecord,
    LibraryAssetFileRecord,
    ProjectRecord,
    SceneObjectRecord,
)
from camera_path.repositories import ProjectRepository
from camera_path.repositories.anchor import AnchorRepository
from camera_path.repositories.exceptions import (
    ProjectNotFoundError,
    ReferenceConflictError,
    RevisionConflictError,
)
from camera_path.services.camera_proposal import (
    CameraProposalProjection,
    CameraProposalResolver,
    StoredCameraProposal,
)
from camera_path.services.comment_events import CommentEvent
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
from camera_path.services.scene_diff_glb import (
    ProposalGlbLibrary,
    ResolvedDecomposition,
    apply_decomposition,
    glb_source_identity,
    source_file,
)
from camera_path.services.scene_diff_operations import (
    CAMERA_COMMANDS,
    SINGLE_CAMERA_COMMANDS,
    STRUCTURAL_COMMANDS,
    NewPlacementId,
    SceneDiffCreateAnchor,
    SceneDiffCreateLight,
    SceneDiffCreateModel,
    SceneDiffDecomposeGlb,
    SceneDiffDeleteLight,
    SceneDiffDeleteModel,
    SceneDiffExecutor,
    SceneDiffGroupObjects,
    SceneDiffObject,
    SceneDiffOperation,
    SceneDiffSetPipelineDraft,
    SceneDiffSetSkybox,
    SceneDiffSetViewportBackground,
    SceneDiffSetViewportVignette,
    SceneDiffUngroupObjects,
    remove_unreferenced_placement,
)
from camera_path.services.scene_diff_projection import (
    ProjectedFile,
    SceneDiffProjection,
    SceneSnapshot,
    StoredSceneProjection,
    occupied_placement_ids,
    snapshot,
)
from camera_path.services.scene_objects import SceneObjectService
from camera_path.services.undo_manager import clear_project_history, current_undo_manager
from camera_path.viewport_appearance import ViewportAppearance

MAX_DIFF_OPERATIONS = 64
HISTORY_REVIEW_REQUIRED = "history-review-required"
Revision = Annotated[int, Field(ge=0, le=9_007_199_254_740_991, strict=True)]
SavedRevision = Annotated[Revision, Field(gt=0)]
OperationList = Annotated[
    list[SceneDiffOperation], Field(min_length=1, max_length=MAX_DIFF_OPERATIONS)
]
operation_list = TypeAdapter(OperationList)
new_placement_id = TypeAdapter(NewPlacementId)


class SceneProposalOperations(SceneDiffObject):
    operations: OperationList

    @model_validator(mode="after")
    def fresh_creation_ids_and_one_skybox(self):
        seen = set()
        skybox_seen = False
        decompose_seen = False
        camera_seen = set()
        for command in self.operations:
            if isinstance(command, CAMERA_COMMANDS):
                if isinstance(command, SINGLE_CAMERA_COMMANDS):
                    if command.op in camera_seen:
                        raise ValueError(f"A proposal may use {command.op} once")
                    camera_seen.add(command.op)
                continue
            if isinstance(
                command,
                (
                    SceneDiffCreateAnchor,
                    SceneDiffSetViewportBackground,
                    SceneDiffSetViewportVignette,
                ),
            ):
                continue  # These operations do not address a scene placement.
            if isinstance(command, SceneDiffSetSkybox):
                if skybox_seen:
                    raise ValueError("A proposal may set the skybox once")
                skybox_seen = True
            if isinstance(command, SceneDiffDecomposeGlb):
                if decompose_seen:
                    raise ValueError("A proposal may decompose one GLB within its byte budget")
                decompose_seen = True
            if (
                isinstance(
                    command, (SceneDiffCreateModel, SceneDiffCreateLight, SceneDiffGroupObjects)
                )
                and command.object_id in seen
            ):
                raise ValueError("Create a placement before any other operation on its ID")
            seen.add(command.object_id)
        return self


class ReplaceCommentSceneDiff(SceneProposalOperations):
    revision: Revision = Field(
        description="Expected proposal revision, or 0 to create the first draft."
    )


ProposalLinkId = Annotated[str, StringConstraints(min_length=1, max_length=128)]


class CreateCommentSceneProposal(SceneProposalOperations):
    pin_ids: list[ProposalLinkId] = Field(
        min_length=1, max_length=64, description="Distinct existing active pins in this project."
    )

    @model_validator(mode="after")
    def distinct_pins(self):
        if len(set(self.pin_ids)) != len(self.pin_ids):
            raise ValueError("Pin IDs must be distinct")
        return self


class ApplyCommentSceneDiff(SceneDiffObject):
    revision: SavedRevision = Field(description="The exact reviewed proposal revision.")
    proposal_id: ProposalLinkId | None = Field(
        default=None, description="The stable reviewed proposal ID. Older clients may omit it."
    )


class CommentSceneDiffReceipt(SceneDiffObject):
    revision: SavedRevision
    reviewed_scene_revision: Revision
    applied_scene_revision: Revision


class CommentSceneDiff(SceneDiffObject):
    state: Literal["none", "draft", "applied"]
    proposal_id: str | None = Field(default=None, description="Omitted for unlinked pins.")
    revision: Revision
    operations: list[SceneDiffOperation]
    receipt: CommentSceneDiffReceipt | None
    projection: SceneDiffProjection | None = Field(
        default=None,
        description="Server-resolved After delta for structural proposals. Omitted on ordinary "
        "drafts; null on a structural draft that no longer matches the saved graph or files.",
    )
    camera_projection: CameraProposalProjection | None = Field(
        default=None,
        description="Exact camera-route and/or private pipeline-draft Before/After. Omitted on "
        "other drafts; null when camera or pipeline dependencies no longer match.",
    )


class CommentSceneProposal(CommentSceneDiff):
    proposal_id: str
    pin_id: str = Field(description="First active linked pin, for compatibility only.")
    pin_ids: list[str] = Field(description="All active peer pins, sorted by pin ID.")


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


def commands(row: Draft) -> list[SceneDiffOperation]:
    data = row.operations
    return operation_list.validate_python(data["commands"] if isinstance(data, dict) else data)


def stored_projection(row: Draft) -> StoredSceneProjection | None:
    data = row.operations
    if isinstance(data, dict) and "projection" in data:
        return StoredSceneProjection.model_validate(data["projection"])
    return None


def stored_camera(row: Draft) -> StoredCameraProposal | None:
    data = row.operations
    if isinstance(data, dict) and "camera" in data:
        return StoredCameraProposal.model_validate(data["camera"])
    return None


def stored_decomposition(row: Draft) -> ResolvedDecomposition | None:
    data = row.operations
    if isinstance(data, dict) and (resolution := data.get("decomposition")) is not None:
        return ResolvedDecomposition.model_validate(resolution)
    return None


def present(row: Draft | None, **fields) -> CommentSceneDiff:
    if row is None:
        return CommentSceneDiff(state="none", revision=0, operations=[], receipt=None)
    if row.applied_scene_revision is not None:
        return CommentSceneDiff(
            state="applied",
            proposal_id=row.id,
            revision=row.revision,
            operations=[],
            receipt=receipt_for(row),
        )
    return CommentSceneDiff(
        state="draft",
        proposal_id=row.id,
        revision=row.revision,
        operations=commands(row),
        receipt=None,
        **fields,
    )


def authored_removal_ids(operations: Iterable[SceneDiffOperation]) -> Iterable[str]:
    for op in operations:
        if isinstance(
            op, (SceneDiffDeleteModel, SceneDiffDeleteLight, SceneDiffUngroupObjects)
        ) or (isinstance(op, SceneDiffSetSkybox) and op.asset is None):
            yield op.object_id


def available_projection(
    stored: StoredSceneProjection,
    revision: int,
    protected: set[str],
    files: dict[tuple[str, str], LibraryAssetFileRecord],
    resolved: ResolvedDecomposition | None,
    operations: list[SceneDiffOperation],
) -> SceneDiffProjection | None:
    changes = stored.changes
    if (
        not review_source_matches(resolved, files)
        or not protected.isdisjoint(changes.removed_object_ids)
        # A placement can be removed and re-created with the same ID in one draft.
        or not protected.isdisjoint(authored_removal_ids(operations))
        or any(
            not (file := files.get((ref.asset_id, ref.file_id)))
            or file.format != ref.format
            or not preview_file_matches(file, ref.format == "png")
            for ref in changes.required_files
        )
    ):
        return None
    return SceneDiffProjection(scene_revision=revision, **dict(changes))


async def protected_ids(session: AsyncSession, project_id: str) -> list[str]:
    return list(
        await session.scalars(
            select(SceneObjectRecord.id)
            .where(
                SceneObjectRecord.project_id == project_id,
                or_(
                    select(CommentPinRecord.scene_object_id)
                    .where(CommentPinRecord.scene_object_id == SceneObjectRecord.id)
                    .exists(),
                    select(ArchivedCommentThreadRecord.scene_object_id)
                    .where(ArchivedCommentThreadRecord.scene_object_id == SceneObjectRecord.id)
                    .exists(),
                ),
            )
            .order_by(SceneObjectRecord.id)
        )
    )


def projection_pairs(stored: StoredSceneProjection) -> list[tuple[str, str]]:
    return [(ref.asset_id, ref.file_id) for ref in stored.changes.required_files]


def review_file_pairs(
    pairs: Iterable[tuple[str, str]], resolved: ResolvedDecomposition | None
) -> Iterable[tuple[str, str]]:
    yield from pairs
    # A saved source can be an Apply dependency without being a scoped preview download.
    if resolved is not None:
        yield resolved.source.pair


def review_source_matches(
    resolved: ResolvedDecomposition | None, files: dict[tuple[str, str], LibraryAssetFileRecord]
) -> bool:
    if resolved is None:
        return True
    # Deterministic asset/file IDs and checksums can survive deletion and regeneration.
    source = resolved.source
    return glb_source_identity(files.get(source.pair)) == source


def new_placement_dependencies(
    before: SceneSnapshot,
    stored: StoredSceneProjection,
    operations: list[SceneDiffOperation],
    resolved: ResolvedDecomposition | None,
) -> set[str]:
    # The local basis fences existing placements. In addition to new upserts, an ordered
    # replay can allocate IDs that it removes again before the final projection. Recover
    # those IDs from the already persisted commands/resolution, including older drafts.
    ids = {row.id for row in stored.changes.upserts}
    ids.update(
        op.object_id
        for op in operations
        if isinstance(op, (SceneDiffCreateModel, SceneDiffCreateLight, SceneDiffGroupObjects))
        or (isinstance(op, SceneDiffSetSkybox) and op.asset is not None)
    )
    if resolved is not None:
        ids.update(resolved.placement_ids)
    return ids.difference(before.objects)


def check_apply_revision(
    row: Draft | None, revision: int, expected: int, proposal_id: str | None
) -> CommentSceneDiffReceipt | None:
    if (
        row is None
        or row.revision != revision
        or (proposal_id is not None and row.id != proposal_id)
    ):
        raise RevisionConflictError("The reviewed proposal is not the current revision")
    if row.applied_scene_revision is not None:
        if row.reviewed_scene_revision != expected:
            raise RevisionConflictError(
                "This proposal was already applied with a different scene revision"
            )
        return receipt_for(row)
    return None


class CommentSceneDiffs:
    def __init__(self, scene: SceneObjectService, camera: CameraProposalResolver) -> None:
        self.scene = scene
        self.camera = camera
        self.sessions = scene.repository.sessions
        self.executor = SceneDiffExecutor(scene.repository)
        self.glbs = ProposalGlbLibrary(self.sessions, self.scene.storage)

    async def get(self, project_id: str, pin_id: str) -> CommentSceneDiff:
        async with self.sessions() as session:
            await session.execute(text("BEGIN"))
            row, revision = await self._read(session, project_id, pin_id)
            fields = {}
            if row is not None and (stored := stored_projection(row)) is not None:
                fields["projection"] = await self._review(
                    session, project_id, revision, row, stored
                )
            if row is not None and (camera := stored_camera(row)) is not None:
                fields["camera_projection"] = await self._review_camera(
                    session,
                    project_id,
                    revision,
                    commands(row),
                    camera,
                )
            return present(row, **fields)

    async def _review_camera(self, session, project_id, revision, operations, stored):
        try:
            camera = await self.camera.resolve(session, project_id, operations, stored)
            return await self.camera.present(session, project_id, camera, revision)
        except ReferenceConflictError:
            return None

    async def _review(
        self,
        session: AsyncSession,
        project_id: str,
        revision: int,
        row: Draft,
        stored: StoredSceneProjection,
    ) -> SceneDiffProjection | None:
        before = await snapshot(session, project_id)
        resolved = stored_decomposition(row)
        operations = commands(row)
        if before.basis != stored.basis or await occupied_placement_ids(
            session,
            project_id,
            new_placement_dependencies(before, stored, operations, resolved),
        ):
            return None
        protected = set(await protected_ids(session, project_id))
        files = await ready_preview_files(
            session, review_file_pairs(projection_pairs(stored), resolved)
        )
        return available_projection(stored, revision, protected, files, resolved, operations)

    async def restore_history_projection(
        self, session: AsyncSession, row: Draft, *, same_placements: bool
    ) -> None:
        stored = stored_projection(row)
        if stored is None:
            return
        operations = commands(row)
        basis = HISTORY_REVIEW_REQUIRED
        # Never rebase across another placement edit or read external panorama
        # bytes under the writer lock. Keep these drafts but require fresh review.
        if same_placements and self._proposed_skybox(operations) is None:
            before = await snapshot(session, row.project_id)
            resolved = stored_decomposition(row)
            try:
                files = await self._projected_files(session, operations, resolved)
                dry_run = await session.begin_nested()
                try:
                    await self._execute(
                        session,
                        row.project_id,
                        operations,
                        None,
                        structural=True,
                        resolved=resolved,
                        preview=True,
                    )
                    after = await snapshot(session, row.project_id)
                    changes = before.compare(after, files)
                finally:
                    await dry_run.rollback()
                if changes.model_dump_json() == stored.changes.model_dump_json():
                    refreshed = StoredSceneProjection(basis=before.basis, changes=changes)
                    if await self._review(session, row.project_id, 0, row, refreshed) is not None:
                        basis = before.basis
            except (HTTPException, IntegrityError, ReferenceConflictError):
                pass  # The restored draft still requires a fresh review.
        row.operations = {
            **row.operations,
            "projection": {**row.operations["projection"], "basis": basis},
        }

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
        links = (
            select(Draft.id.label("proposal_id"), CommentPinRecord.id.label("pin_id"))
            .join(CommentPinRecord, self._linked_proposal())
            .where(
                Draft.project_id == project_id,
                CommentPinRecord.suspended_by_anchor_id.is_(None),
                Draft.applied_scene_revision.is_(None),
            )
            .subquery()
        )
        # Select the (potentially large) draft JSON only once, not once per linked pin.
        first_pins = (
            select(links.c.proposal_id, func.min(links.c.pin_id).label("first_pin"))
            .group_by(links.c.proposal_id)
            .subquery()
        )
        scoped = (
            select(Draft, first_pins.c.first_pin)
            .join(first_pins, first_pins.c.proposal_id == Draft.id)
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
                    .order_by(scoped.c.first_pin)
                )
            ).all()
            if not rows:
                raise ProjectNotFoundError(project_id)
            revision = rows[0][0]
            drafts = [
                (row, commands(row), stored_projection(row), stored_decomposition(row))
                for _, row in rows
                if row is not None
            ]
            if public:
                # Job definitions can contain private prompts and Library input references.
                # Mixed drafts are atomic: never show a guest a partial proposal.
                drafts = [
                    draft
                    for draft in drafts
                    if not any(isinstance(op, SceneDiffSetPipelineDraft) for op in draft[1])
                ]
            membership: dict[str, list[str]] = {row.id: [] for row, *_ in drafts}
            if membership:
                for proposal_id, pin_id in await session.execute(
                    select(links).order_by(links.c.pin_id)
                ):
                    if proposal_id in membership:
                        membership[proposal_id].append(pin_id)
            versions = [
                (stored, resolved) for _, _, stored, resolved in drafts if stored is not None
            ]
            protected = await protected_ids(session, project_id)
            before = await snapshot(session, project_id) if versions else None
            candidates = {
                row.id: new_placement_dependencies(before, stored, operations, resolved)
                for row, operations, stored, resolved in drafts
                if before is not None and stored is not None and before.basis == stored.basis
            }
            occupied = await occupied_placement_ids(
                session, project_id, (id_ for ids in candidates.values() for id_ in ids)
            )
            pairs = [
                pair
                for stored, resolved in versions
                for pair in review_file_pairs(projection_pairs(stored), resolved)
            ]
            if public:
                pairs.extend(
                    pair
                    for _, operations, stored, _ in drafts
                    if stored is None
                    for pair, _ in preview_references(operations)
                )
            ready = await ready_preview_files(session, pairs)
            proposals = []
            protected_set = set(protected)
            for row, operations, stored, resolved in drafts:
                fields = {}
                if stored is not None:
                    ids = candidates.get(row.id)
                    fields["projection"] = (
                        available_projection(
                            stored, revision, protected_set, ready, resolved, operations
                        )
                        if ids is not None and occupied.isdisjoint(ids)
                        else None
                    )
                if (camera := stored_camera(row)) is not None:
                    fields["camera_projection"] = await self._review_camera(
                        session,
                        project_id,
                        revision,
                        operations,
                        camera,
                    )
                proposals.append(
                    CommentSceneProposal(
                        proposal_id=row.id,
                        pin_id=membership[row.id][0],
                        pin_ids=membership[row.id],
                        state="draft",
                        revision=row.revision,
                        operations=operations,
                        receipt=None,
                        **fields,
                    )
                )
            public_removals = (
                {
                    object_id
                    for proposal in proposals
                    for object_id in authored_removal_ids(proposal.operations)
                }
                if public
                else None
            )
            if public_removals is None:
                return PendingCommentSceneDiffs(
                    scene_revision=revision, proposals=proposals, protected_object_ids=protected
                )
            refs = [
                (proposal, pair, panorama)
                for proposal in proposals
                if "projection" not in proposal.model_fields_set
                and (
                    "camera_projection" not in proposal.model_fields_set
                    or proposal.camera_projection is not None
                )
                for pair, panorama in preview_references(proposal.operations)
            ]
            refs.extend(
                (proposal, (ref.asset_id, ref.file_id), ref.format == "png")
                for proposal in proposals
                if proposal.projection is not None
                and (
                    "camera_projection" not in proposal.model_fields_set
                    or proposal.camera_projection is not None
                )
                for ref in proposal.projection.required_files
            )
            assets = {}
            for proposal, pair, panorama in refs:
                if pair in assets or not (file := ready.get(pair)):
                    continue
                if preview_file_matches(file, panorama):
                    assets[pair] = preview_asset(
                        project_id, proposal.pin_id, proposal.revision, file
                    )
            return PublicPendingScenePreviews(
                scene_revision=revision,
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
            row, scene_revision = await self._read(session, project_id, pin_id, public=True)
            if row is None or row.applied_scene_revision is not None or row.revision != revision:
                raise KeyError("Pending proposal not found")
            operations = commands(row)
            if any(isinstance(op, SceneDiffSetPipelineDraft) for op in operations):
                raise KeyError("Pending proposal not found")
            if (camera := stored_camera(row)) is not None and (
                await self._review_camera(session, project_id, scene_revision, operations, camera)
                is None
            ):
                raise KeyError("Pending proposal file not found")
            pair = (asset_id, file_id)
            if (stored := stored_projection(row)) is not None:
                if pair not in projection_pairs(stored) or (
                    await self._review(session, project_id, scene_revision, row, stored) is None
                ):
                    raise KeyError("Pending proposal file not found")
                formats = {
                    ref.format == "png"
                    for ref in stored.changes.required_files
                    if (ref.asset_id, ref.file_id) == pair
                }
            else:
                formats = {
                    panorama for ref, panorama in preview_references(operations) if ref == pair
                }
            if formats:
                file = (await ready_preview_files(session, [pair])).get(pair)
                if file is not None and any(preview_file_matches(file, mode) for mode in formats):
                    return file
            raise KeyError("Pending proposal file not found")

    @staticmethod
    def _linked_proposal():
        return (Draft.id == CommentPinRecord.proposal_id) & (
            Draft.project_id == CommentPinRecord.project_id
        )

    @classmethod
    async def _read(
        cls, session: AsyncSession, project_id: str, pin_id: str, *, public: bool = False
    ) -> tuple[Draft | None, int]:
        # A single read keeps pin identity, proposal and canonical revision coherent.
        row = (
            await session.execute(
                select(Draft, ProjectRecord.revision)
                .select_from(CommentPinRecord)
                .join(ProjectRecord, ProjectRecord.id == CommentPinRecord.project_id)
                .outerjoin(Draft, cls._linked_proposal())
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
    async def _lock_project(session: AsyncSession, project_id: str) -> int:
        current = await lock_project_revision(session, project_id)
        if current is None:
            raise ProjectNotFoundError(project_id)
        return current

    @classmethod
    async def _author_target(
        cls, session: AsyncSession, project_id: str, pin_ids: list[str], revision: int
    ) -> tuple[list[CommentPinRecord], Draft | None]:
        rows = (
            await session.execute(
                select(CommentPinRecord, Draft)
                .outerjoin(Draft, cls._linked_proposal())
                .where(
                    CommentPinRecord.project_id == project_id,
                    CommentPinRecord.id.in_(pin_ids),
                    CommentPinRecord.suspended_by_anchor_id.is_(None),
                )
                .order_by(CommentPinRecord.id)
            )
        ).all()
        if len(rows) != len(pin_ids):
            raise KeyError("Comment pin not found")
        for pin, row in rows:
            if pin.proposal_id is not None and row is None:
                raise ReferenceConflictError("The comment proposal link is invalid")
            cls._check_replace_revision(row, revision)
        # A nonzero revision is only accepted by the single-pin replacement path.
        return [pin for pin, _ in rows], rows[0][1]

    @staticmethod
    async def _active_pin_ids(
        session: AsyncSession, project_id: str, proposal_id: str
    ) -> list[str]:
        return list(
            await session.scalars(
                select(CommentPinRecord.id)
                .where(
                    CommentPinRecord.project_id == project_id,
                    CommentPinRecord.proposal_id == proposal_id,
                    CommentPinRecord.suspended_by_anchor_id.is_(None),
                )
                .order_by(CommentPinRecord.id)
            )
        )

    def _publish_update(self, project_id: str, pin_ids: list[str]) -> None:
        self.scene.events.publish_committed(
            *(CommentEvent.comment("updated", project_id, pin_id) for pin_id in pin_ids)
        )

    async def replace(
        self, project_id: str, pin_id: str, data: ReplaceCommentSceneDiff
    ) -> CommentSceneDiff:
        return await self._write(project_id, [pin_id], data.revision, data)

    async def create(self, project_id: str, data: CreateCommentSceneProposal) -> CommentSceneDiff:
        return await self._write(project_id, data.pin_ids, 0, data)

    async def _write(
        self, project_id: str, pin_ids: list[str], expected: int, data: SceneProposalOperations
    ) -> CommentSceneDiff:
        new_proposal_id = new_id()
        raw = data.model_dump(mode="json", exclude_unset=True, by_alias=True)["operations"]
        # Execute the same deserialized commands now and at Apply, including normalizers
        # used by the legacy command types. Only a structural draft needs a dry run.
        operations = (
            operation_list.validate_python(raw)
            if any(isinstance(op, STRUCTURAL_COMMANDS) for op in data.operations)
            else None
        )
        validated = None
        if operations is not None and (skybox := self._proposed_skybox(operations)) is not None:
            async with self.sessions() as session:
                await self._author_target(session, project_id, pin_ids, expected)
            validated = await self._prepare_skybox(skybox)
        async with (
            self._prepare_decomposition(
                project_id, pin_ids, expected, operations, validated, new_proposal_id
            ) as prepared,
            self.sessions.begin() as session,
        ):
            # The no-op revision lock serializes with Apply, pin deletion and conversion.
            # Structural commands execute in a savepoint that is always rolled back.
            current = await self._lock_project(session, project_id)
            pins, row = await self._author_target(session, project_id, pin_ids, expected)
            fields = {}
            payload = raw
            if any(isinstance(op, CAMERA_COMMANDS) for op in data.operations):
                camera = await self.camera.resolve(
                    session, project_id, operation_list.validate_python(raw)
                )
                serialized = camera.model_dump(mode="json", by_alias=True)
                payload = {"commands": raw, "camera": serialized}
                # The route uses exclude_unset for legacy fields. Publish the exact
                # stored shape on both the replacement response and subsequent reads.
                fields["camera_projection"] = await self.camera.present(
                    session, project_id, StoredCameraProposal.model_validate(serialized), current
                )
            if operations is not None:
                before = await snapshot(session, project_id)
                resolved = None
                if prepared is not None:
                    basis, publication = prepared
                    if before.basis != basis:
                        raise ReferenceConflictError("The scene changed during GLB preparation")
                    await self.glbs.insert(session, publication)
                    resolved = publication.resolved
                files = await self._projected_files(session, operations, resolved)
                dry_run = await session.begin_nested()
                try:
                    await self._execute(
                        session,
                        project_id,
                        operations,
                        validated,
                        structural=True,
                        resolved=resolved,
                        preview=True,
                    )
                    after = await snapshot(session, project_id)
                    changes = before.compare(after, files)
                finally:
                    await dry_run.rollback()
                stored = StoredSceneProjection(basis=before.basis, changes=changes)
                if isinstance(payload, list):
                    payload = {"commands": raw}
                payload["projection"] = stored.model_dump(mode="json")
                if resolved is not None:
                    payload["decomposition"] = resolved.model_dump(mode="json")
                fields["projection"] = SceneDiffProjection(scene_revision=current, **dict(changes))
            creating = row is None
            if creating:
                row = Draft(id=new_proposal_id, project_id=project_id)
                session.add(row)
            row.revision = expected + 1
            row.operations = payload
            if creating:
                # Insert the proposal before assigning its identity to any peer.
                await session.flush()
                for pin in pins:
                    pin.proposal_id = row.id
                affected = [pin.id for pin in pins]
            else:
                affected = await self._active_pin_ids(session, project_id, row.id)
            result = present(row, **fields)
        self._publish_update(project_id, affected)
        return result

    @asynccontextmanager
    async def _prepare_decomposition(
        self, project_id, pin_ids, revision, operations, validated, new_proposal_id
    ):
        selected = next(
            (
                (i, op)
                for i, op in enumerate(operations or ())
                if isinstance(op, SceneDiffDecomposeGlb)
            ),
            None,
        )
        if selected is None:
            yield None
            return
        index, op = selected
        async with self.sessions.begin() as session:
            await self._lock_project(session, project_id)
            _, row = await self._author_target(session, project_id, pin_ids, revision)
            proposal_id = row.id if row is not None else new_proposal_id
            basis = (await snapshot(session, project_id)).basis
            dry_run = await session.begin_nested()
            try:
                await self._execute(
                    session,
                    project_id,
                    operations[:index],
                    validated,
                    structural=True,
                    preview=True,
                )
                target, source = await source_file(session, project_id, op.object_id)
                name = target.name
            finally:
                await dry_run.rollback()
        async with self.glbs.prepare(
            source, op, name=name, project_id=project_id, proposal_id=proposal_id
        ) as prepared:
            yield basis, prepared

    @staticmethod
    def _check_replace_revision(row: Draft | None, expected: int) -> None:
        revision = row.revision if row is not None else 0
        if expected != revision or (row is not None and row.applied_scene_revision is not None):
            raise RevisionConflictError("The proposal changed or has already been applied")

    @staticmethod
    async def _projected_files(
        session: AsyncSession,
        operations: list[SceneDiffOperation],
        resolved: ResolvedDecomposition | None = None,
    ) -> list[ProjectedFile]:
        refs = dict(preview_references(operations))
        if resolved is not None:
            refs.update((pair, False) for pair in resolved.file_pairs())
        ready = await ready_preview_files(session, review_file_pairs(refs, resolved))
        if not review_source_matches(resolved, ready):
            raise ReferenceConflictError("The structural proposal no longer matches the scene")
        result = []
        for pair, panorama in refs.items():
            file = ready.get(pair)
            if not file or not preview_file_matches(file, panorama):
                raise ReferenceConflictError("A proposal file is not ready or has the wrong format")
            result.append(ProjectedFile(asset_id=pair[0], file_id=pair[1], format=file.format))
        return result

    @staticmethod
    def _proposed_skybox(operations: list[SceneDiffOperation]) -> SceneDiffSetSkybox | None:
        return next(
            (
                op
                for op in operations
                if isinstance(op, SceneDiffSetSkybox) and op.asset is not None
            ),
            None,
        )

    async def _prepare_skybox(self, skybox):
        try:
            return await self.scene._validate_skybox(skybox.asset.asset_id, skybox.asset.file_id)
        except (KeyError, ValueError, HTTPException) as error:
            # An identical Apply may have completed during preflight. The locked check
            # must still recognize that receipt before reporting a dependency failure.
            return error

    async def _execute(
        self,
        session,
        project_id,
        operations,
        validated,
        *,
        structural=False,
        resolved=None,
        preview=False,
    ):
        bounds_dirty = False
        for index, op in enumerate(operations, 1):
            try:
                if isinstance(op, CAMERA_COMMANDS):
                    continue  # Disjoint from placements; camera state has its own projection.
                if isinstance(op, SceneDiffCreateAnchor):
                    # Authoritative data is already validated. Anchors are not
                    # placement dependencies, so a projection never inserts them.
                    if not preview:
                        await AnchorRepository(session).add(project_id, op.data)
                elif isinstance(op, SceneDiffSetSkybox):
                    await self._set_skybox(session, project_id, op, validated)
                elif isinstance(op, (SceneDiffSetViewportBackground, SceneDiffSetViewportVignette)):
                    # Appearance is not part of the structural placement dry run. The same
                    # typed patch is folded for display and written only in the Apply transaction.
                    if not preview:
                        project = await session.get(ProjectRecord, project_id)
                        current = ViewportAppearance.from_storage(project.viewport_appearance)
                        changes = (
                            current.with_changes({"background": op.changes})
                            if isinstance(op, SceneDiffSetViewportBackground)
                            else current.with_changes({"vignette": op.changes})
                        )
                        project.viewport_appearance = changes.to_storage()
                elif isinstance(op, SceneDiffDecomposeGlb):
                    if resolved is None:
                        raise ReferenceConflictError("The GLB decomposition is not prepared")
                    await apply_decomposition(
                        session, self.scene.repository, project_id, op, resolved
                    )
                    bounds_dirty = True
                elif await self.executor.execute(session, project_id, op):
                    bounds_dirty = True
            except (KeyError, ReferenceConflictError) as error:
                raise ReferenceConflictError(f"Operation {index}: {error.args[0]}") from error
            except ValueError as error:
                message = f"Operation {index}: {error.args[0]}"
                if structural:
                    raise ReferenceConflictError(message) from error
                raise HTTPException(422, message) from error
        return bounds_dirty

    async def apply(
        self, project_id: str, pin_id: str, expected: int, data: ApplyCommentSceneDiff
    ) -> CommentSceneDiffReceipt:
        # Panorama verification can read storage. Never do it under the writer lock.
        # It is preflight only; the transaction rechecks the proposal, scene and file identity.
        async with self.sessions() as session:
            row, current = await self._read(session, project_id, pin_id)
            if receipt := check_apply_revision(row, data.revision, expected, data.proposal_id):
                return receipt
            require_project_revision(expected, current)
            skybox = self._proposed_skybox(commands(row))
        validated = await self._prepare_skybox(skybox) if skybox is not None else None

        async with self.sessions.begin() as session:
            await self._lock_project(session, project_id)
            row, current = await self._read(session, project_id, pin_id)
            if receipt := check_apply_revision(row, data.revision, expected, data.proposal_id):
                return receipt
            require_project_revision(expected, current)
            operations = commands(row)
            stored = stored_projection(row)
            camera = stored_camera(row)
            if camera is None and any(isinstance(op, CAMERA_COMMANDS) for op in operations):
                raise ReferenceConflictError("The camera proposal has no reviewed projection")
            resolved = stored_decomposition(row)
            if stored is not None:
                if stored.basis == HISTORY_REVIEW_REQUIRED:
                    raise ReferenceConflictError(
                        "Review the restored structural proposal again before applying"
                    )
                before = await snapshot(session, project_id)
                files = await self._projected_files(session, operations, resolved)
                if (
                    before.basis != stored.basis
                    or files != stored.changes.required_files
                    or await occupied_placement_ids(
                        session,
                        project_id,
                        new_placement_dependencies(before, stored, operations, resolved),
                    )
                ):
                    raise ReferenceConflictError(
                        "The structural proposal no longer matches the scene"
                    )
            history = current_undo_manager.get()
            if (
                camera is not None
                and camera.pipeline is not None
                and any(not isinstance(op, SceneDiffSetPipelineDraft) for op in operations)
            ):
                # Private job definitions are not replayable. Mixed Apply is an
                # explicit project-wide history boundary, committed with the job
                # and scene. Never let Undo skip across the applied proposal.
                await clear_project_history(session, project_id)
                if history is not None:
                    history.user_id = None
            elif history is not None:
                await history.begin(session, project_id, expected + 1)
            if camera is not None:
                await self.camera.apply(session, project_id, operations, camera)
            bounds_dirty = await self._execute(
                session,
                project_id,
                operations,
                validated,
                structural=stored is not None,
                resolved=resolved,
            )
            if stored is not None:
                after = await snapshot(session, project_id)
                if (
                    before.compare(after, files).model_dump_json()
                    != stored.changes.model_dump_json()
                ):
                    raise ReferenceConflictError(
                        "The structural proposal no longer resolves as reviewed"
                    )
            if bounds_dirty:
                await refresh_project_bbox(session, project_id)
            applied = await advance_project_revision(session, project_id, expected)
            row.reviewed_scene_revision = expected
            row.applied_scene_revision = applied
            row.operations = []  # No persistent command history or undo payload.
            receipt = receipt_for(row)
            affected = await self._active_pin_ids(session, project_id, row.id)
        self._publish_update(project_id, affected)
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
