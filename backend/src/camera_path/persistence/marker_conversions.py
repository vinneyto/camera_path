from typing import Any

from sqlalchemy import JSON, ForeignKey, Integer, Text
from sqlalchemy.orm import Mapped, mapped_column

from camera_path.persistence.records import Base


class ArchivedCommentThreadRecord(Base):
    """Private thread data owned by an active anchor, not an active comment pin."""

    __tablename__ = "archived_comment_threads"

    anchor_id: Mapped[str] = mapped_column(
        ForeignKey("anchors.id", ondelete="CASCADE"), primary_key=True
    )
    scene_object_id: Mapped[str | None] = mapped_column(
        ForeignKey("scene_objects.id", ondelete="SET NULL"), index=True
    )
    snapshot: Mapped[dict[str, Any]] = mapped_column(JSON)


class MarkerConversionRecord(Base):
    __tablename__ = "marker_conversions"

    project_id: Mapped[str] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), primary_key=True
    )
    client_conversion_id: Mapped[str] = mapped_column(Text, primary_key=True)
    payload_hash: Mapped[str] = mapped_column(Text)
    expected_revision: Mapped[int] = mapped_column(Integer)
