from __future__ import annotations

from pydantic import (
    BaseModel,
    Field,
)

from camera_path.models.common import (
    new_id,
)
from camera_path.models.project import (
    Project,
)
from camera_path.models.trajectory import (
    CompiledTrajectory,
)


class ChatMessage(BaseModel):
    id: str = Field(default_factory=new_id)
    message: str = Field(min_length=1, max_length=10_000)
    selected_object_id: str | None = Field(default=None, max_length=200)
    attachment_ids: list[str] = Field(default_factory=list, max_length=8)


class ChatResult(BaseModel):
    answer: str
    project: Project
    compiled: CompiledTrajectory


class ChatResponse(BaseModel):
    answer: str
    compiled: CompiledTrajectory
