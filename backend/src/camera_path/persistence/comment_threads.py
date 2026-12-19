from typing import Any

from sqlalchemy import JSON, BigInteger, Boolean, ForeignKey, Index, Integer, Text, false
from sqlalchemy.orm import Mapped, mapped_column

from camera_path.persistence.records import Base


def comment_document(text: str, *, owner_scope: tuple[str, str] | None = None) -> dict[str, Any]:
    metadata = (
        {"source": "camera_path", "project_id": owner_scope[0], "thread_id": owner_scope[1]}
        if owner_scope is not None else {}
    )
    return {"version": 1, "text": text, "metadata": metadata}


class CommentMessageRecord(Base):
    __tablename__ = "comment_messages"
    __table_args__ = (
        Index("ix_comment_messages_pin_sequence", "pin_id", "sequence"),
        Index("ux_comment_messages_gateway_origin", "pin_id", "gateway_origin", unique=True),
    )

    sequence: Mapped[int] = mapped_column(Integer, primary_key=True)
    id: Mapped[str] = mapped_column(Text, unique=True)
    pin_id: Mapped[str] = mapped_column(ForeignKey("comment_pins.id", ondelete="CASCADE"))
    document: Mapped[dict[str, Any]] = mapped_column(JSON(none_as_null=True))
    created_at: Mapped[int | None] = mapped_column(BigInteger)
    edited_at: Mapped[int | None] = mapped_column(BigInteger)
    is_solution: Mapped[bool] = mapped_column(Boolean, default=False, server_default=false())
    author_kind: Mapped[str | None] = mapped_column(Text)
    scene_view: Mapped[dict[str, Any] | None] = mapped_column(JSON(none_as_null=True))
    gateway_origin: Mapped[str | None] = mapped_column(Text)
    gateway_order: Mapped[int | None] = mapped_column(BigInteger)
    gateway_started: Mapped[bool] = mapped_column(Boolean, default=False, server_default=false())

    @property
    def text(self) -> str:
        return self.document["text"]

    def replace_text(self, text: str) -> None:
        # Replace the top-level value so SQLAlchemy writes the change without mutating metadata.
        self.document = {**self.document, "text": text}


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
