from sqlalchemy import JSON, Boolean, ForeignKey, Integer, Text, false
from sqlalchemy.orm import Mapped, mapped_column

from camera_path.persistence.records import Base


class SceneEditHistoryRecord(Base):
    __tablename__ = "scene_edit_history"

    project_id: Mapped[str] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), primary_key=True
    )
    user_id: Mapped[str] = mapped_column(Text, primary_key=True)
    revision: Mapped[int] = mapped_column(Integer, primary_key=True)
    label: Mapped[str] = mapped_column(Text)
    undone: Mapped[bool] = mapped_column(Boolean, server_default=false())
    operations: Mapped[list[dict]] = mapped_column(JSON)
