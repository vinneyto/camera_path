from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import text

from camera_path.models import Anchor, AnchorCreate, AnchorUpdate, Project, SplineSegment, new_id
from camera_path.persistence.records import LibraryAssetRecord
from camera_path.repositories.anchor import AnchorRepository
from camera_path.services.anchor_replacement import replace_anchor
from camera_path.services.base import ServiceBase
from camera_path.services.revisions import require_project_revision


class AnchorAssetReplacement(BaseModel):
    model_config = ConfigDict(extra="forbid")

    library_asset_id: UUID
    library_asset_file_id: str | None = Field(default=None, min_length=1, max_length=128)


class AnchorReplacementResult(BaseModel):
    scene_object_id: str
    removed_anchor_id: str


class AnchorService(ServiceBase):
    async def _save_anchors(self, draft: Project, expected: int) -> Project:
        async with self._transaction(draft, expected) as session:
            await AnchorRepository(session).replace(draft.id, draft.anchors)
        return draft

    async def add_anchor(self, project_id: str, data: AnchorCreate) -> Project:
        draft = await self.repository.get(project_id)
        expected = draft.revision
        anchor = Anchor(id=new_id(), **data.model_dump())
        draft.anchors[anchor.id] = anchor
        return await self._save_anchors(draft, expected)

    async def update_anchor(self, project_id: str, anchor_id: str, data: AnchorUpdate) -> Project:
        draft = await self.repository.get(project_id)
        expected = draft.revision
        if anchor_id not in draft.anchors:
            raise KeyError(f"anchor {anchor_id} not found")
        patch = data.model_dump(exclude_unset=True, exclude_none=True)
        draft.anchors[anchor_id] = draft.anchors[anchor_id].model_copy(update=patch)
        return await self._save_anchors(draft, expected)

    async def delete_anchor(
        self, project_id: str, anchor_id: str, *, expected_revision: int | None = None
    ) -> Project:
        draft = await self.repository.get(project_id)
        expected = draft.revision
        if expected_revision is not None:
            require_project_revision(expected_revision, expected)
        if anchor_id not in draft.anchors:
            raise KeyError(f"anchor {anchor_id} not found")
        for segment in draft.segments:
            references = (
                segment.anchor_ids
                if isinstance(segment, SplineSegment)
                else [segment.start_anchor_id, segment.center_anchor_id, segment.end_anchor_id]
            )
            if anchor_id in references:
                raise ValueError(f"anchor {anchor_id} is used by segment {segment.id}")
        del draft.anchors[anchor_id]
        return await self._save_anchors(draft, expected)

    async def replace_with_asset(
        self, project_id: str, anchor_id: str, data: AnchorAssetReplacement, expected: int
    ) -> AnchorReplacementResult:
        async with self.repository.session_factory.begin() as session:
            await session.execute(text("BEGIN IMMEDIATE"))
            asset = await session.get(LibraryAssetRecord, str(data.library_asset_id))
            if asset is None:
                raise KeyError("Library asset not found")
            record = await replace_anchor(
                session,
                project_id,
                anchor_id,
                asset,
                expected=expected,
                file_id=data.library_asset_file_id,
            )
        return AnchorReplacementResult(scene_object_id=record.id, removed_anchor_id=anchor_id)
