from __future__ import annotations

from typing import Literal

from pydantic import (
    BaseModel,
    Field,
)

from camera_path.models.common import (
    new_id,
)


class ChatSelection(BaseModel):
    scene_object_id: str
    kind: Literal["anchor", "model", "scene_point", "trajectory"]
    resource_id: str
    name: str


class ChatAttachment(BaseModel):
    id: str
    name: str
    format: Literal["png", "jpg", "jpeg", "webp"]
    url: str
    library_asset_id: str | None = None


class ChatHistoryMessage(BaseModel):
    id: str = Field(default_factory=new_id)
    role: Literal["user", "assistant"]
    content: str
    selected_object: ChatSelection | None = None
    attachments: list[ChatAttachment] = Field(default_factory=list)
    job_ids: list[str] = Field(default_factory=list, exclude_if=lambda ids: not ids)


class ChatHistory(BaseModel):
    messages: list[ChatHistoryMessage] = Field(default_factory=list)
