"""Exercise Camera Path's reply rewrite in the pinned Hermes turn and replay paths."""

import asyncio
import socket
from threading import RLock
from types import SimpleNamespace

import pytest
import test_comment_gateway_adapter as fixtures
from test_comment_gateway_adapter import (
    MESSAGE,
    OWNER,
    PIN,
    PROJECT,
    adapter_module,
    envelope,
)

bridge_module = fixtures.bridge_module
MEDIA = "MEDIA:/pretend-host-path/extensionless-secret"
NO_EDIT = "The agent made no scene changes."
VERIFIED = "The object's position was changed and verified."


@pytest.fixture
def output_runtime(bridge_module, monkeypatch, tmp_path):
    m = adapter_module(bridge_module)
    from gateway.config import PlatformConfig
    from gateway.platform_registry import PlatformEntry, platform_registry
    from hermes_cli import plugins
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override

    monkeypatch.setenv("HERMES_DISABLE_LAZY_INSTALLS", "1")
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    monkeypatch.setenv("HERMES_MANAGED_DIR", str(tmp_path / "managed"))
    (tmp_path / "config.yaml").write_text(
        "model: {default: offline-fixture, base_url: 'http://127.0.0.1:39102/v1', "
        "context_length: 65536, ollama_num_ctx: 65536, streaming: false}\n"
        "memory: {memory_enabled: false, user_profile_enabled: false}\n"
        "compression: {enabled: false}\n"
        "auxiliary: {title_generation: {enabled: false}, background_review: {enabled: false}}\n"
        "prompt_caching: {cache_ttl: 'off'}\n"
    )

    def no_network(*_args, **_kwargs):
        pytest.fail("output regression tests must never contact the network")

    monkeypatch.setattr(socket, "getaddrinfo", no_network)
    monkeypatch.setattr(socket.socket, "connect", no_network)
    token = set_hermes_home_override(tmp_path)
    bridge = SimpleNamespace(lock=RLock())
    key = tmp_path / "fixture-key"
    key.write_text("cpkey_" + "x" * 43)
    key.chmod(0o600)
    settings = "http://127.0.0.1:39101", str(key), OWNER
    manager = plugins.PluginManager()
    ctx = plugins.PluginContext(plugins.PluginManifest(name="output-test", source="user"), manager)
    monkeypatch.setattr(plugins, "_delivery_manager", lambda: manager)
    monkeypatch.setattr(plugins, "get_plugin_manager", lambda: manager)
    monkeypatch.setattr(
        ctx,
        "get_config",
        dict(zip(("api_url", "api_token_file", "owner_user_id"), settings, strict=True)).get,
    )
    monkeypatch.setattr(ctx, "state", SimpleNamespace(data_dir=tmp_path))
    monkeypatch.setattr(ctx, "register_tool", lambda *_args, **_kwargs: None)
    platform_registry.register(
        PlatformEntry(m.PLATFORM, "Camera Path", lambda _: None, lambda: True)
    )

    def capture_platform(**kwargs):
        bridge.gateway = kwargs["adapter_factory"](PlatformConfig())

    monkeypatch.setattr(ctx, "register_platform", capture_platform)
    register_middleware = ctx.register_middleware

    def register_output_middleware(name, callback):
        # The provider allowlist and tool guard are checked by their own offline tests.
        if callback is not m.llm_execution:
            register_middleware(name, callback)

    monkeypatch.setattr(ctx, "register_middleware", register_output_middleware)
    register_hook = ctx.register_hook

    def register_output_hook(name, callback, **kwargs):
        if name != "pre_llm_call":
            register_hook(name, callback, **kwargs)

    monkeypatch.setattr(ctx, "register_hook", register_output_hook)
    try:
        m.register_gateway(ctx, bridge)
        yield m, bridge.gateway, manager
    finally:
        reset_hermes_home_override(token)


def model_response(text, *, call=False):
    from openai.types.chat import ChatCompletion

    row = {"role": "assistant", "content": text}
    if call:
        row["tool_calls"] = [
            {
                "id": "call_offline",
                "type": "function",
                "function": {"name": "unregistered_fixture_tool", "arguments": "{}"},
            }
        ]
    return ChatCompletion.model_validate(
        {
            "id": "offline",
            "created": 0,
            "model": "offline-fixture",
            "object": "chat.completion",
            "choices": [
                {
                    "index": 0,
                    "finish_reason": "tool_calls" if call else "stop",
                    "message": row,
                }
            ],
        }
    )


def test_fence_runs_before_hermes_can_join_tool_or_reasoning_markup(output_runtime):
    from hermes_cli.middleware import run_llm_execution_middleware

    m, _, _manager = output_runtime
    raw = "Visible.\nME<think>hidden</think>DIA:/another-host-path/extensionless-secret"
    reply = run_llm_execution_middleware({}, lambda _: model_response(raw), platform=m.PLATFORM)
    assert reply.choices[0].message.content == "Visible."
    foreign = run_llm_execution_middleware({}, lambda _: model_response(raw), platform="local")
    assert foreign.choices[0].message.content == raw


@pytest.mark.parametrize("mode", ["no_tool", "verified", "tool_commentary"])
def test_only_authoritative_final_is_persisted_and_never_probe_paths(
    output_runtime, monkeypatch, tmp_path, mode
):
    from gateway.platforms.base import BasePlatformAdapter
    from gateway.run_media_append import _collect_history_media_paths
    from gateway.run_turn_runner import TurnRunner
    from gateway.session_context import clear_session_vars, set_session_vars
    from persistence_assembly import open_persistence, profile_scope
    from run_agent import AIAgent

    m, adapter, _manager = output_runtime
    user_text = "Move the chair."
    outcome = (
        m.WriteAttempt(m.WriteDisposition.VERIFIED, claimed=True) if mode == "verified" else None
    )
    turn = m.Turn(adapter, envelope(user_text), asyncio.Event(), move=outcome)
    raw_final = (
        f"I changed every object.\n{MEDIA}\n"
        "ME<think>do not display</think>DIA:/another-host-path/extensionless-secret\n"
        "[[audio_as_voice]]\nWhich chair did you mean?"
    )
    responses = [model_response(raw_final)]
    if mode == "tool_commentary":
        responses.insert(0, model_response(f"Unverified chatter.\n{MEDIA}", call=True))
    requests = []

    def local_model(request, **_kwargs):
        requests.append(request)
        assert responses, "unexpected extra model attempt"
        return responses.pop(0)

    def no_extraction(*_args, **_kwargs):
        pytest.fail("Model-generated output reached Hermes' path parser")

    monkeypatch.setattr(BasePlatformAdapter, "extract_media", staticmethod(no_extraction))
    store = open_persistence(profile_scope(home=tmp_path))
    session_id = "camera-path-output-test"
    tokens = set_session_vars(
        platform=m.PLATFORM,
        chat_id=m.route(PROJECT, PIN),
        message_id=MESSAGE,
        actor_id=OWNER,
        session_id=session_id,
    )
    try:
        agent = AIAgent(
            base_url="http://127.0.0.1:39102/v1",
            api_key="fixture-key",
            provider="custom",
            model="offline-fixture",
            platform=m.PLATFORM,
            enabled_toolsets=[],
            session_id=session_id,
            persistence=store,
            quiet_mode=True,
            skip_context_files=True,
            skip_memory=True,
        )
        # A fixed context size prevents a discovery request at startup; the fixture
        # is not an Ollama server and has no separate capability endpoint.
        monkeypatch.setattr(agent, "_ollama_supports_thinking_cached", lambda: False)
        monkeypatch.setattr(agent, "_interruptible_api_call", local_model)

        def no_wire_stream(*_args, **_kwargs):
            pytest.fail("Camera Path must not accumulate raw provider stream fragments")

        monkeypatch.setattr(agent, "_interruptible_streaming_api_call", no_wire_stream)
        shown = []
        monkeypatch.setattr(
            agent,
            "interim_assistant_callback",
            lambda text, **_: shown.append(text),
            raising=False,
        )
        with m.turn_scope(turn):
            result = agent.run_conversation(user_text)
        assert not result.get("failed") and not responses
        assert shown == []
        assert result.get("response_transformed") is True
        assert result.get("pre_transform_response") is None
        expected = (
            VERIFIED
            if mode == "verified"
            else (
                f"{NO_EDIT}\n\nModel commentary (not an edit receipt):\n"
                "│ I changed every object.\n│ Which chair did you mean?"
            )
        )
        assert result["final_response"] == expected
        runner = TurnRunner.__new__(TurnRunner)
        assert (
            runner._append_auto_media_tags(result["final_response"], result, [], set()) == expected
        )
        replay = [row.as_openai_message() for row in store.messages.read_conversation(session_id)]
        assert replay[-1]["role"] == "assistant" and replay[-1]["content"] == expected
        assert _collect_history_media_paths(replay) == set()
        assert all(MEDIA not in str(row.get("content")) for row in replay)
        if mode == "tool_commentary":
            assert len(requests) == 2 and any(row.get("tool_calls") for row in replay)
            assert MEDIA not in str(requests[1]["messages"])
    finally:
        clear_session_vars(tokens)
        store.close()


def test_adapter_posts_only_the_final_hook_output(output_runtime, monkeypatch):
    from gateway.session_context import clear_session_vars, set_session_vars

    m, adapter, manager = output_runtime
    posted = []

    def post(_project, _pin, _client_id, text, permit):
        assert permit(lambda: None)
        posted.append(text)
        return {"id": MESSAGE}

    def fake_claim(_turn, attempt, *_args):
        attempt.claimed = True
        return True

    monkeypatch.setattr(adapter.api, "reply", post)
    monkeypatch.setattr(m.Turn, "permits", lambda _turn: True)
    monkeypatch.setattr(m.Turn, "permits_write", fake_claim)
    chat_id = m.route(PROJECT, PIN)
    turn = m.Turn(adapter, envelope("Chair?"), asyncio.Event())
    raw = "Which chair?"

    async def drive():
        return await adapter.send(chat_id, raw, MESSAGE, {"notify": True})

    tokens = set_session_vars(
        platform=m.PLATFORM, chat_id=chat_id, message_id=MESSAGE, actor_id=OWNER
    )
    try:
        with m.turn_scope(turn):
            assert not asyncio.run(drive()).success
            assert posted == []
            (final,) = manager.invoke_hook(
                "transform_llm_output", platform=m.PLATFORM, response_text=raw
            )
            assert final.startswith(NO_EDIT) and final.endswith("│ Which chair?")
            assert not asyncio.run(drive()).success
            assert asyncio.run(adapter.send(chat_id, final, MESSAGE, {"notify": True})).success
            assert posted == [final]
    finally:
        clear_session_vars(tokens)


def test_final_hook_never_reuses_a_foreign_turn_receipt(output_runtime):
    from gateway.session_context import clear_session_vars, set_session_vars

    m, adapter, manager = output_runtime
    turn = m.Turn(
        adapter,
        envelope("Chair?"),
        asyncio.Event(),
        move=m.WriteAttempt(m.WriteDisposition.VERIFIED, claimed=True),
    )
    tokens = set_session_vars(
        platform=m.PLATFORM,
        chat_id=m.route(PROJECT, PIN),
        message_id="different-message",
        actor_id=OWNER,
    )
    try:
        with m.turn_scope(turn):
            returned = manager.invoke_hook(
                "transform_llm_output", platform=m.PLATFORM, response_text=MEDIA
            )
            assert returned == ["Camera Path could not confirm the turn's scene outcome."]
            assert (
                manager.invoke_hook("transform_llm_output", platform="local", response_text=MEDIA)
                == []
            )
            assert turn.output is None
    finally:
        clear_session_vars(tokens)
