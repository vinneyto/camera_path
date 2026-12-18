from sqlalchemy import BigInteger, Boolean, CheckConstraint, ForeignKey, Index, Integer, Text, false
from sqlalchemy.orm import Mapped, mapped_column

from camera_path.persistence.records import Base


class CommentEventRecord(Base):
    __tablename__ = "comment_event_outbox"
    __table_args__ = (
        CheckConstraint("version > 0", name="ck_comment_event_version"),
        CheckConstraint("attempts >= 0", name="ck_comment_event_attempts"),
        Index(
            "ix_comment_event_due", "project_id", "delivered_at_ms", "next_attempt_ms", "event_id"
        ),
        Index("ix_comment_event_pin", "pin_id"),
        Index(
            "ix_comment_event_runs_due", "version", "publisher_username", "delivered_at_ms",
            "next_attempt_ms", "event_id",
        ),
    )

    event_id: Mapped[str] = mapped_column(Text, primary_key=True)
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"))
    pin_id: Mapped[str] = mapped_column(ForeignKey("comment_pins.id", ondelete="CASCADE"))
    message_id: Mapped[str] = mapped_column(
        ForeignKey("comment_messages.id", ondelete="CASCADE"), unique=True
    )
    version: Mapped[int] = mapped_column(Integer)
    project_revision: Mapped[int] = mapped_column(Integer)
    has_annotation: Mapped[bool] = mapped_column(Boolean)
    created_at_ms: Mapped[int] = mapped_column(BigInteger)
    attempts: Mapped[int] = mapped_column(Integer)
    next_attempt_ms: Mapped[int] = mapped_column(BigInteger)
    delivered_at_ms: Mapped[int | None] = mapped_column(BigInteger)
    publisher_username: Mapped[str | None] = mapped_column(Text)
    hermes_destination: Mapped[str | None] = mapped_column(Text)
    hermes_run_id: Mapped[str | None] = mapped_column(Text)
    hermes_input: Mapped[str | None] = mapped_column(Text)
    hermes_observation: Mapped[str | None] = mapped_column(Text)
    gateway_submit_pending: Mapped[bool] = mapped_column(Boolean, server_default=false())


class CommentGatewayThreadRecord(Base):
    __tablename__ = "comment_gateway_threads"
    __table_args__ = (Index("ix_comment_gateway_threads_due", "next_poll_ms", "pin_id"),)

    pin_id: Mapped[str] = mapped_column(
        ForeignKey("comment_pins.id", ondelete="CASCADE"), primary_key=True
    )
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"))
    publisher_username: Mapped[str] = mapped_column(Text)
    destination: Mapped[str] = mapped_column(Text)
    handle: Mapped[str | None] = mapped_column(Text)
    cursor: Mapped[str | None] = mapped_column(Text)
    next_poll_ms: Mapped[int] = mapped_column(BigInteger)
