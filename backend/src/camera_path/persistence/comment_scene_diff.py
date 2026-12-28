from sqlalchemy import JSON, CheckConstraint, Integer, Text
from sqlalchemy.orm import Mapped, mapped_column

from camera_path.persistence.records import Base, ProjectChildRecord

DIFF_REVISION_CHECK = "revision > 0"
RECEIPT_CHECK = (
    "(reviewed_scene_revision IS NULL AND applied_scene_revision IS NULL) OR "
    "(reviewed_scene_revision IS NOT NULL AND applied_scene_revision IS NOT NULL AND "
    "reviewed_scene_revision >= 0 AND applied_scene_revision = reviewed_scene_revision + 1)"
)


class SceneProposalRecord(ProjectChildRecord, Base):
    """A project-owned current draft or terminal receipt, independent of pin lifetime."""

    __tablename__ = "scene_proposals"
    __table_args__ = (
        CheckConstraint(DIFF_REVISION_CHECK, name="ck_scene_proposal_revision"),
        CheckConstraint(RECEIPT_CHECK, name="ck_scene_proposal_receipt"),
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    revision: Mapped[int] = mapped_column(Integer)
    # Legacy drafts are operation lists; structural drafts additionally retain the
    # resolved After delta and its dependency fence in this same JSON column.
    operations: Mapped[list[dict] | dict] = mapped_column(JSON)
    reviewed_scene_revision: Mapped[int | None] = mapped_column(Integer)
    applied_scene_revision: Mapped[int | None] = mapped_column(Integer)
