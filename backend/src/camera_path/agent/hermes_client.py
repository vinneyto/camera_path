"""Client for the dedicated Hermes gateway's Chat Completions API."""

import asyncio
from collections.abc import AsyncGenerator, AsyncIterator
from contextlib import asynccontextmanager
from typing import Any

import httpx
from httpx_sse import aconnect_sse

from camera_path.chat_agent import AgentUnavailableError, AgentUpstreamError
from camera_path.config import HermesProfile

ALLOWED_TOOLS = frozenset(
    {"mcp_camera_path_get_project_state", "mcp_camera_path_set_default_speed"}
)


class HermesClient:
    def __init__(self, transport: httpx.AsyncBaseTransport | None = None) -> None:
        self.transport = transport

    @asynccontextmanager
    async def _connect(self, profile: HermesProfile) -> AsyncIterator[httpx.AsyncClient]:
        try:
            async with (
                asyncio.timeout(120),
                httpx.AsyncClient(
                    base_url=str(profile.url).rstrip("/") + "/",
                    headers={"Authorization": f"Bearer {profile.api_key.get_secret_value()}"},
                    timeout=httpx.Timeout(60, connect=5),
                    follow_redirects=False,
                    trust_env=False,
                    transport=self.transport,
                ) as client,
            ):
                response = await client.get("toolsets")
                response.raise_for_status()
                # Hermes v1.0 lists configurable built-in and plugin toolsets here.
                # The profile's native MCP allowlist is configured separately.
                for item in response.json()["data"]:
                    if item["enabled"] is True and (
                        item["name"] not in {"camera_path", "mcp-camera_path"}
                        or not set(item["tools"]) <= ALLOWED_TOOLS
                    ):
                        raise AgentUnavailableError("Hermes has an unexpected toolset enabled.")
                yield client
        except (
            httpx.HTTPError,
            ValueError,
            KeyError,
            TypeError,
            IndexError,
            TimeoutError,
        ) as error:
            raise AgentUpstreamError("Hermes request failed") from error

    async def answer(
        self, profile: HermesProfile, messages: list[dict[str, Any]], turn_id: str
    ) -> str:
        async with self._connect(profile) as client:
            response = await client.post(
                "chat/completions",
                json={"model": profile.model, "messages": messages, "stream": False},
                headers={"Idempotency-Key": turn_id},
            )
            response.raise_for_status()
            choice = response.json()["choices"][0]
            reply = choice["message"]["content"]
            if choice["finish_reason"] != "stop" or not isinstance(reply, str) or not reply.strip():
                raise AgentUpstreamError("Hermes did not complete the turn")
            return reply

    async def stream(
        self, profile: HermesProfile, messages: list[dict[str, Any]], turn_id: str
    ) -> AsyncGenerator[str, None]:
        async with (
            self._connect(profile) as client,
            aconnect_sse(
                client,
                "POST",
                "chat/completions",
                json={"model": profile.model, "messages": messages, "stream": True},
                headers={"Idempotency-Key": turn_id},
            ) as source,
        ):
            source.response.raise_for_status()
            finished = False
            async for event in source.aiter_sse():
                if event.event == "error":
                    raise AgentUpstreamError("Hermes did not complete the turn")
                if event.event != "message":
                    continue
                if event.data == "[DONE]":
                    if finished:
                        return
                    break
                choices = event.json()["choices"]
                if not choices:
                    continue
                choice = choices[0]
                text = choice["delta"].get("content")
                if isinstance(text, str) and text:
                    yield text
                reason = choice.get("finish_reason")
                if reason is not None:
                    if reason != "stop":
                        raise AgentUpstreamError("Hermes did not complete the turn")
                    finished = True
        raise AgentUpstreamError("Hermes stream ended before completing the turn")
