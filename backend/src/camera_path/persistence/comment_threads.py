from sqlalchemy import (
    BigInteger,
    CheckConstraint,
    ForeignKey,
    Index,
    Integer,
    Text,
    UniqueConstraint,
    select,
)
from sqlalchemy.orm import Mapped, mapped_column

from camera_path.persistence.records import Base, CommentPinRecord


class CommentMessageRecord(Base):
    __tablename__ = "comment_messages"
    __table_args__ = (
        CheckConstraint("kind IN ('comment', 'progress', 'result')", name="ck_comment_kind"),
        UniqueConstraint("reply_to_message_id", "event_id", name="uq_comment_message_event"),
        Index("ix_comment_messages_pin_sequence", "pin_id", "sequence"),
    )

    sequence: Mapped[int] = mapped_column(Integer, primary_key=True)
    id: Mapped[str] = mapped_column(Text, unique=True)
    pin_id: Mapped[str] = mapped_column(ForeignKey("comment_pins.id", ondelete="CASCADE"))
    text: Mapped[str] = mapped_column(Text)
    kind: Mapped[str] = mapped_column(Text)
    created_at: Mapped[int | None] = mapped_column(BigInteger)
    edited_at: Mapped[int | None] = mapped_column(BigInteger)
    reply_to_message_id: Mapped[str | None] = mapped_column(
        ForeignKey("comment_messages.id", ondelete="CASCADE")
    )
    event_id: Mapped[str | None] = mapped_column(Text)
    event_status: Mapped[str | None] = mapped_column(Text)


class CommentFixRequestRecord(Base):
    __tablename__ = "comment_fix_requests"
    __table_args__ = (
        CheckConstraint(
            "status IN ('queued', 'claimed', 'succeeded', 'failed')", name="ck_comment_fix_status"
        ),
        CheckConstraint(
            "(status = 'queued' AND receiver_id IS NULL AND claim_id IS NULL) OR "
            "(status <> 'queued' AND receiver_id IS NOT NULL AND claim_id IS NOT NULL)",
            name="ck_comment_fix_owner",
        ),
        Index("ix_comment_fix_queue", "status", "created_at", "id"),
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    message_id: Mapped[str] = mapped_column(
        ForeignKey("comment_messages.id", ondelete="CASCADE"), unique=True
    )
    submitted_text: Mapped[str] = mapped_column(Text)
    created_at: Mapped[int] = mapped_column(BigInteger)
    status: Mapped[str] = mapped_column(Text)
    receiver_id: Mapped[str | None] = mapped_column(Text)
    claim_id: Mapped[str | None] = mapped_column(Text)
    execution_token_sha256: Mapped[str | None] = mapped_column(Text)


class CommentFixOperationRecord(Base):
    __tablename__ = "comment_fix_operations"

    # One successful edit per request. Keep the receipt even if the scene object is later removed.
    request_id: Mapped[str] = mapped_column(
        ForeignKey("comment_fix_requests.id", ondelete="CASCADE"), primary_key=True
    )
    operation_id: Mapped[str] = mapped_column(Text)
    object_id: Mapped[str] = mapped_column(Text)
    before_name: Mapped[str] = mapped_column(Text)
    name: Mapped[str] = mapped_column(Text)
    revision: Mapped[int] = mapped_column(Integer)


def pending_comment_fixes(project_id: str, pin_id: str | None = None):
    query = (
        select(CommentFixRequestRecord.id)
        .join(CommentMessageRecord, CommentMessageRecord.id == CommentFixRequestRecord.message_id)
        .join(CommentPinRecord, CommentPinRecord.id == CommentMessageRecord.pin_id)
        .where(
            CommentPinRecord.project_id == project_id,
            CommentFixRequestRecord.status.in_(("queued", "claimed")),
        )
    )
    return query if pin_id is None else query.where(CommentPinRecord.id == pin_id)


class CommentSubmissionRecord(Base):
    __tablename__ = "comment_submissions"

    project_id: Mapped[str] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), primary_key=True
    )
    client_message_id: Mapped[str] = mapped_column(Text, primary_key=True)
    payload_hash: Mapped[str] = mapped_column(Text)
    # Deliberately keep the receipt on pin deletion so even a retry with a fresh ETag
    # cannot recreate a deleted pin and dispatch again.
    message_id: Mapped[str] = mapped_column(Text)
    expected_revision: Mapped[int] = mapped_column(Integer)
