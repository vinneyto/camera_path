"""Persist API key metadata and digests."""

from sqlalchemy import CheckConstraint, Integer, Text
from sqlalchemy.orm import Mapped, mapped_column

from camera_path.persistence.records import Base


class ApiKeyRecord(Base):
    __tablename__ = "api_keys"
    __table_args__ = (CheckConstraint("role IN ('agent', 'worker')", name="ck_api_keys_role"),)

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    name: Mapped[str] = mapped_column(Text, nullable=False)
    role: Mapped[str] = mapped_column(Text, nullable=False)
    digest: Mapped[str] = mapped_column(Text, nullable=False, unique=True)
    credential_version: Mapped[str] = mapped_column(Text, nullable=False)
    created_at: Mapped[int] = mapped_column(Integer, nullable=False)
