"""Durable outbox for Camera Path's optional graph-only comment worker."""

from sqlalchemy import BigInteger, CheckConstraint, ForeignKey, Index, Integer, Text
from sqlalchemy.orm import Mapped, mapped_column

from camera_path.persistence.records import Base

STATES = (
    "queued",
    "starting",
    "running",
    "published",
    "saved",
    "failed",
    "unsupported",
    "ambiguous",
    "stale",
)
STATE_CHECK = "state IN (" + ", ".join(repr(state) for state in STATES) + ")"


class HermesCommentJob(Base):
    __tablename__ = "hermes_comment_jobs"
    __table_args__ = (
        CheckConstraint(STATE_CHECK, name="ck_hermes_comment_job_state"),
        Index("ix_hermes_comment_job_dispatch", "state", "admitted_at", "id"),
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    project_id: Mapped[str] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), index=True
    )
    # Keep the outcome when a thread/message disappears; never follow a replacement thread.
    pin_id: Mapped[str] = mapped_column(Text)
    message_id: Mapped[str] = mapped_column(Text, unique=True)
    message_version: Mapped[int] = mapped_column(Integer)
    author_id: Mapped[str] = mapped_column(Text)
    state: Mapped[str] = mapped_column(Text)
    admitted_at: Mapped[int] = mapped_column(BigInteger)
    started_at: Mapped[int | None] = mapped_column(BigInteger)
    finished_at: Mapped[int | None] = mapped_column(BigInteger)
