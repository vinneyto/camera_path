from sqlalchemy import JSON, ForeignKey, Index, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from camera_path.persistence.records import Base

# All private comment media lives here. Keeping a common prefix means older
# servers also deny access to newer private object types through public routes.
COMMENT_ANNOTATION_PREFIX = "_comment_annotations/"


def is_comment_annotation(object_key: str) -> bool:
    return object_key.startswith(COMMENT_ANNOTATION_PREFIX)


class CommentAnnotationRecord(Base):
    __tablename__ = "comment_annotations"
    __table_args__ = (
        UniqueConstraint("project_id", "pin_id", "message_id", name="uq_comment_annotation_scope"),
        Index("ix_comment_annotations_project_id", "project_id"),
    )

    asset_id: Mapped[str] = mapped_column(
        ForeignKey("library_assets.id", ondelete="CASCADE"), primary_key=True
    )
    # SET NULL makes project deletion an immediate access revocation with a durable cleanup record.
    project_id: Mapped[str | None] = mapped_column(ForeignKey("projects.id", ondelete="SET NULL"))
    # Historical download locator, not message ownership. Library originals remain
    # accessible to the editor until the project is deleted, even after pin deletion.
    pin_id: Mapped[str] = mapped_column(Text)
    message_id: Mapped[str] = mapped_column(Text)
    replay: Mapped[dict] = mapped_column(JSON)


class CommentMessageAttachmentRecord(Base):
    __tablename__ = "comment_message_attachments"

    # One screenshot per message for now. Removing a message drops only its link.
    message_id: Mapped[str] = mapped_column(
        ForeignKey("comment_messages.id", ondelete="CASCADE"), primary_key=True
    )
    asset_id: Mapped[str] = mapped_column(
        ForeignKey("comment_annotations.asset_id", ondelete="CASCADE"), unique=True
    )
