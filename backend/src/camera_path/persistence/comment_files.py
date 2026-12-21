from sqlalchemy import ForeignKey, ForeignKeyConstraint, Index, Integer, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from camera_path.persistence.comment_annotations import COMMENT_ANNOTATION_PREFIX
from camera_path.persistence.records import Base

COMMENT_FILE_PREFIX = f"{COMMENT_ANNOTATION_PREFIX}originals/"


class CommentFileOriginalRecord(Base):
    __tablename__ = "comment_file_originals"
    __table_args__ = (
        ForeignKeyConstraint(
            ["asset_id", "file_id"],
            ["library_asset_files.asset_id", "library_asset_files.id"],
            ondelete="CASCADE",
        ),
        UniqueConstraint("message_id", "position", name="uq_comment_file_message_position"),
        Index("ix_comment_file_originals_project_id", "project_id"),
    )

    asset_id: Mapped[str] = mapped_column(Text, primary_key=True)
    file_id: Mapped[str] = mapped_column(Text)
    # Project deletion immediately revokes the Library download. Deleting a pin
    # drops the live links, but its private Library originals survive as before.
    project_id: Mapped[str | None] = mapped_column(ForeignKey("projects.id", ondelete="SET NULL"))
    message_id: Mapped[str | None] = mapped_column(
        ForeignKey("comment_messages.id", ondelete="SET NULL")
    )
    position: Mapped[int] = mapped_column(Integer)
