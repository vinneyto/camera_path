from sqlalchemy import JSON, CheckConstraint, ForeignKey, Integer
from sqlalchemy.orm import Mapped, mapped_column

from camera_path.persistence.records import Base

DIFF_REVISION_CHECK = "revision > 0"
RECEIPT_CHECK = (
    "(reviewed_scene_revision IS NULL AND applied_scene_revision IS NULL) OR "
    "(reviewed_scene_revision IS NOT NULL AND applied_scene_revision IS NOT NULL AND "
    "reviewed_scene_revision >= 0 AND applied_scene_revision = reviewed_scene_revision + 1)"
)


class CommentSceneDiffRecord(Base):
    """One current draft or its terminal receipt, owned by the original pin."""

    __tablename__ = "comment_scene_diffs"
    __table_args__ = (
        CheckConstraint(DIFF_REVISION_CHECK, name="ck_comment_scene_diff_revision"),
        CheckConstraint(RECEIPT_CHECK, name="ck_comment_scene_diff_receipt"),
    )

    pin_id: Mapped[str] = mapped_column(
        ForeignKey("comment_pins.id", ondelete="CASCADE"), primary_key=True
    )
    revision: Mapped[int] = mapped_column(Integer)
    # Legacy drafts are operation lists; structural drafts additionally retain the
    # resolved After delta and its dependency fence in this same JSON column.
    operations: Mapped[list[dict] | dict] = mapped_column(JSON)
    reviewed_scene_revision: Mapped[int | None] = mapped_column(Integer)
    applied_scene_revision: Mapped[int | None] = mapped_column(Integer)
