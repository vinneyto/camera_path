"""Conversation tool activity and immutable scene proposal payloads (not manual drafts)."""

from sqlalchemy import (
    JSON,
    BigInteger,
    CheckConstraint,
    ForeignKey,
    Integer,
    Text,
    UniqueConstraint,
)
from sqlalchemy.orm import Mapped, mapped_column

from camera_path.persistence.records import Base


class CommentToolActivityRecord(Base):
    __tablename__ = "comment_tool_activities"
    __table_args__ = (
        CheckConstraint("tool IN ('read_scene', 'create_proposal')", name="ck_comment_tool_name"),
        CheckConstraint(
            "(state = 'started' AND finished_at IS NULL) OR "
            "(state IN ('succeeded', 'failed') AND finished_at IS NOT NULL)",
            name="ck_comment_tool_outcome",
        ),
    )

    message_id: Mapped[str] = mapped_column(
        ForeignKey("comment_messages.id", ondelete="CASCADE"), primary_key=True
    )
    # The source message can subsequently be edited/deleted; that must not rewrite history.
    turn_message_id: Mapped[str] = mapped_column(Text)
    turn_message_version: Mapped[int] = mapped_column(Integer)
    tool: Mapped[str] = mapped_column(Text)
    state: Mapped[str] = mapped_column(Text)
    finished_at: Mapped[int | None] = mapped_column(BigInteger)


class CommentProposalVersionRecord(Base):
    __tablename__ = "comment_proposal_versions"
    __table_args__ = (
        UniqueConstraint("pin_id", "number", name="uq_comment_proposal_number"),
        UniqueConstraint("pin_id", "turn_message_id", name="uq_comment_proposal_turn"),
        CheckConstraint("number > 0", name="ck_comment_proposal_number"),
    )

    # The publication activity is the attributed message and stable idempotency key.
    version_id: Mapped[str] = mapped_column(
        ForeignKey("comment_tool_activities.message_id", ondelete="CASCADE"), primary_key=True
    )
    pin_id: Mapped[str] = mapped_column(ForeignKey("comment_pins.id", ondelete="CASCADE"))
    turn_message_id: Mapped[str] = mapped_column(Text)
    number: Mapped[int] = mapped_column(Integer)
    base_scene_revision: Mapped[int] = mapped_column(Integer)
    operations: Mapped[list[dict]] = mapped_column(JSON)
    asset_files: Mapped[list[dict]] = mapped_column(JSON)
    dependency_fingerprint: Mapped[str] = mapped_column(Text)
    summary: Mapped[str] = mapped_column(Text)


class CommentProposalApplyRecord(Base):
    __tablename__ = "comment_proposal_applies"

    version_id: Mapped[str] = mapped_column(
        ForeignKey("comment_proposal_versions.version_id", ondelete="CASCADE"), primary_key=True
    )
    applied_scene_revision: Mapped[int] = mapped_column(Integer)
