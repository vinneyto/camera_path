from typing import Any

from sqlalchemy import JSON, BigInteger, Boolean, ForeignKey, Index, Integer, Text, false, text
from sqlalchemy.orm import Mapped, mapped_column

from camera_path.persistence.records import Base


class CommentMessageRecord(Base):
    __tablename__ = "comment_messages"
    __table_args__ = (
        Index("ix_comment_messages_pin_sequence", "pin_id", "sequence"),
        Index(
            "ix_comment_messages_hermes_pending",
            "sequence",
            sqlite_where=text("hermes_pending IS 1"),
            postgresql_where=text("hermes_pending IS TRUE"),
        ),
    )

    sequence: Mapped[int] = mapped_column(Integer, primary_key=True)
    id: Mapped[str] = mapped_column(Text, unique=True)
    pin_id: Mapped[str] = mapped_column(ForeignKey("comment_pins.id", ondelete="CASCADE"))
    text: Mapped[str] = mapped_column(Text)
    created_at: Mapped[int | None] = mapped_column(BigInteger)
    edited_at: Mapped[int | None] = mapped_column(BigInteger)
    # Unlike edited_at, this does not collide for edits in the same millisecond.
    version: Mapped[int] = mapped_column(Integer, nullable=False, server_default="1")
    # Only an enabled, committed editor submission sets this marker; claim consumes it.
    hermes_pending: Mapped[bool] = mapped_column(Boolean, default=False, server_default=false())
    # Include a prior turn's (later appended) reply when the next input arrived rapidly.
    hermes_reply_to_sequence: Mapped[int | None] = mapped_column(Integer)
    is_solution: Mapped[bool] = mapped_column(Boolean, default=False, server_default=false())
    author_kind: Mapped[str | None] = mapped_column(Text)
    scene_view: Mapped[dict[str, Any] | None] = mapped_column(JSON(none_as_null=True))
    # Historical display slots may differ from the original insertion order.
    display_sequence: Mapped[int | None] = mapped_column(Integer)
    # Historical attribution survives deletion/recreation of the editor account.
    author_id: Mapped[str | None] = mapped_column(Text)


class CommentProjectLinkRecord(Base):
    __tablename__ = "comment_project_links"
    __table_args__ = (Index("ix_comment_project_links_project_id", "project_id"),)

    message_id: Mapped[str] = mapped_column(
        ForeignKey("comment_messages.id", ondelete="CASCADE"), primary_key=True
    )
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"))


class CommentSubmissionRecord(Base):
    __tablename__ = "comment_submissions"

    project_id: Mapped[str] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), primary_key=True
    )
    client_message_id: Mapped[str] = mapped_column(Text, primary_key=True)
    payload_hash: Mapped[str] = mapped_column(Text)
    # Keep receipts until project deletion so retries cannot recreate deleted or reset pins.
    message_id: Mapped[str] = mapped_column(Text)
    expected_revision: Mapped[int] = mapped_column(Integer)
