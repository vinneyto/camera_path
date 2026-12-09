"""Contract for replying to Camera Path chat messages."""

from __future__ import annotations

from collections.abc import AsyncIterator
from typing import Literal, Protocol, TypedDict, runtime_checkable

from fastapi import Request

from camera_path.models import ChatMessage, ChatResult


class AgentUnavailableError(RuntimeError):
    """The agent is unavailable before it can start generating a reply."""


class AgentUpstreamError(RuntimeError):
    """An upstream request failed while generating a reply."""


class ChatDeltaEvent(TypedDict):
    type: Literal["delta"]
    text: str


class ChatResultEvent(TypedDict):
    type: Literal["result"]
    result: ChatResult


ChatEvent = ChatDeltaEvent | ChatResultEvent


async def replay_chat_events(result: ChatResult) -> AsyncIterator[ChatEvent]:
    yield {"type": "delta", "text": result.answer}
    yield {"type": "result", "result": result}


class ChatAgent(Protocol):
    """Persist the user message by ID and return the saved assistant reply and project."""

    def ensure_available(self) -> None:
        """Raise AgentUnavailableError if a stream cannot be started."""
        ...

    async def handle(
        self,
        project_id: str,
        message: str,
        message_id: str,
        selected_object_id: str | None = None,
        attachment_ids: list[str] | None = None,
        request: Request | None = None,
        *,
        allow_destructive: bool = True,
    ) -> ChatResult: ...

    def handle_stream(
        self,
        project_id: str,
        message: str,
        message_id: str,
        selected_object_id: str | None = None,
        attachment_ids: list[str] | None = None,
        request: Request | None = None,
        *,
        allow_destructive: bool = True,
    ) -> AsyncIterator[ChatEvent]:
        """Yield text deltas and a final result. The route may have saved the user message."""
        ...


@runtime_checkable
class PreparesChatStream(Protocol):
    async def prepare_stream(
        self, project_id: str, data: ChatMessage, request: Request | None
    ) -> AsyncIterator[ChatEvent]:
        """Reserve the turn and validate the request before opening the response stream."""
        ...
