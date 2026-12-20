"""The commit log belongs to the pin; its result message outlives discarded entries."""

from sqlalchemy import JSON, ForeignKey, ForeignKeyConstraint, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from camera_path.persistence.records import Base


class CommentSceneCommitRecord(Base):
    __tablename__ = "comment_scene_commits"
    __table_args__ = (
        UniqueConstraint("pin_id", "published_revision", name="uq_comment_scene_commit_order"),
        UniqueConstraint("message_id", name="uq_comment_scene_commit_message"),
        ForeignKeyConstraint(
            ["pin_id", "message_id"],
            ["comment_messages.pin_id", "comment_messages.id"],
            name="fk_comment_scene_commit_thread_message",
            deferrable=True,
            initially="DEFERRED",
        ),
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    pin_id: Mapped[str] = mapped_column(ForeignKey("comment_pins.id", ondelete="CASCADE"))
    message_id: Mapped[str] = mapped_column(Text)
    published_revision: Mapped[int]
    forward: Mapped[list[dict]] = mapped_column(JSON)
    inverse: Mapped[list[dict]] = mapped_column(JSON)
