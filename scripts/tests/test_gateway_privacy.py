"""Camera Path Gateway privacy checks using the pinned SDK, without model/network I/O."""

import asyncio
import json
from types import SimpleNamespace

import pytest
import test_comment_gateway_adapter as gateway_fixtures
from test_comment_gateway_adapter import (
    OWNER,
    Context,
    adapter_module,
    binding,
    envelope,
)

bridge_module = gateway_fixtures.bridge_module


def approved_profile():
    return {
        "platform_toolsets": {"camera-path": ["camera-path", "no_mcp"]},
        "tools": {"tool_search": {"enabled": "off"}},
        "gateway": {"platforms": {"camera-path": {"skip_context_files": True}}},
        "memory": {"memory_enabled": False, "user_profile_enabled": False},
        "compression": {"enabled": False},
        "auxiliary": {
            "title_generation": {"enabled": False},
            "background_review": {"enabled": False},
        },
        "prompt_caching": {"cache_ttl": "off"},
        "model": {"provider": "custom:reviewed", "default": "probe-model", "streaming": False},
        "custom_providers": [
            {
                "name": "reviewed",
                "base_url": "http://127.0.0.1:49100/v1",
                "api_mode": "chat_completions",
                "api_key": "fixture-key-not-persisted",
            }
        ],
    }


@pytest.fixture
def configured(bridge_module, monkeypatch, tmp_path):
    m = adapter_module(bridge_module)
    ctx = Context()
    settings = {"mode": "gateway", "owner_user_id": OWNER, "api_url": "http://127.0.0.1:49101"}
    monkeypatch.setattr(ctx, "get_config", settings.get)
    monkeypatch.setattr(m, "get_hermes_home", lambda: tmp_path)
    monkeypatch.setattr(m, "get_process_hermes_home", lambda: tmp_path)
    config = approved_profile()

    def save():
        (tmp_path / "config.yaml").write_text(json.dumps(config))

    save()
    return m, ctx, settings, config, save


def test_old_gateway_binding_cannot_restore_or_admit(bridge_module, monkeypatch):
    ctx = Context()
    ctx.state["binding"] = {**binding(), "mode": "gateway"}
    bridge = bridge_module.Bridge(ctx)

    def forbidden(*_args, **_kwargs):
        pytest.fail("Legacy approval must not touch the relay or restore the socket")

    monkeypatch.setattr(bridge, "_relay", forbidden)
    monkeypatch.setattr(bridge, "_listen", forbidden)
    bridge.restore_gateway_listener()
    assert not bridge.allows(envelope())
    assert ctx.state["binding"]["phase"] == "approval-changed"


def test_provider_streaming_must_be_disabled_separately_from_display(configured):
    m, ctx, _settings, config, save = configured
    assert m.gateway_approval(ctx)
    config["model"].pop("streaming")
    save()
    assert m.gateway_approval(ctx) is None


@pytest.mark.parametrize("drift", ["publisher", "api_origin", "model", "model_url", "image_mode"])
def test_approval_is_nonsecret_and_drift_sticky(bridge_module, configured, monkeypatch, drift):
    m, ctx, settings, config, save = configured
    original = m.gateway_approval(ctx)
    assert bridge_module.matches(bridge_module.APPROVAL, original)
    active = {**binding(), "mode": "gateway", "approval": original}
    ctx.state["binding"] = active
    config["custom_providers"][0]["api_key"] = "rotated-operator-key"
    save()
    assert m.gateway_approval(ctx) == original
    assert bridge_module.Bridge(ctx).allows(envelope())
    assert "fixture-key" not in json.dumps(ctx.state) and "rotated-operator-key" not in json.dumps(
        ctx.state
    )

    def drift_field(value):
        if drift == "publisher":
            settings["owner_user_id"] = value
        elif drift == "api_origin":
            settings["api_url"] = value
        elif drift == "model":
            config["model"]["default"] = value
        elif drift == "model_url":
            config["custom_providers"][0]["base_url"] = value
        else:
            monkeypatch.setattr(m, "IMAGE_MODE", value)
        save()

    before, after = {
        "publisher": (OWNER, "different@example.test"),
        "api_origin": ("http://127.0.0.1:49101", "http://127.0.0.1:49102"),
        "model": ("probe-model", "new-model"),
        "model_url": ("http://127.0.0.1:49100/v1", "http://127.0.0.1:49109/v1"),
        "image_mode": ("metadata-only", "another-image-mode"),
    }[drift]
    drift_field(after)
    replacement = m.gateway_approval(ctx)
    assert bridge_module.matches(bridge_module.APPROVAL, replacement) and replacement != original
    restarted = bridge_module.Bridge(ctx)
    assert not restarted.allows(envelope())
    drift_field(before)
    assert m.gateway_approval(ctx) == original
    assert not restarted.allows(envelope())
    assert ctx.state["binding"] == {**active, "phase": "approval-changed"}


def test_enable_pins_approval_and_requires_original_control_to_reenable(
    bridge_module, configured, monkeypatch
):
    m, ctx, _settings, config, save = configured
    bridge = bridge_module.Bridge(ctx)
    bridge.gateway = SimpleNamespace(same_settings=lambda: True)
    monkeypatch.setattr(bridge, "_listen", lambda: None)
    control = binding()
    remote = dict.fromkeys(bridge_module.COUNTS, 0) | {
        "generation": None,
        "session_id": None,
        "enabled_since_ms": None,
        "control_revision": "mock",
    }

    def relay(op, _project, **fields):
        if op == "enable":
            remote.update(
                generation=fields["generation"], session_id=fields["session_id"], enabled_since_ms=1
            )
        elif op == "disable":
            remote.update(generation=None, session_id=None, enabled_since_ms=None)
        return remote.copy()

    monkeypatch.setattr(bridge, "_relay", relay)

    def command(text, user=control["owner"]):
        return bridge.command(
            text,
            session_id=control["id"],
            session_key=control["route"],
            platform="local",
            source=SimpleNamespace(chat_id=control["id"], user_id=user),
        )

    assert "enabled for" in command(f"enable {control['project']}")
    original = ctx.state["binding"].copy()
    assert original["approval"] == m.gateway_approval(ctx)
    config["model"]["default"] = "different-model"
    save()
    assert "approval is missing or changed" in command("status")
    assert "not enabled" in command("disable", user="someone-else")
    assert "disabled" in command("disable") and remote["generation"] is None
    assert "enabled for" in command(f"enable {control['project']}")
    assert ctx.state["binding"]["approval"] != original["approval"]
    assert ctx.state["binding"]["generation"] != original["generation"]


def test_unapproved_effective_request_never_invokes_sdk_transport(
    bridge_module, configured, monkeypatch
):
    from hermes_cli import plugins
    from hermes_cli.middleware import run_llm_execution_middleware

    m, ctx, _settings, _config, _save = configured
    original = {**binding(), "mode": "gateway", "approval": m.gateway_approval(ctx)}
    ctx.state["binding"] = original
    bridge = bridge_module.Bridge(ctx)
    monkeypatch.setattr(m.Turn, "permits", lambda _turn: True)
    monkeypatch.setattr(
        plugins,
        "_delivery_manager",
        lambda: SimpleNamespace(_middleware={"llm_execution": [m.llm_execution]}),
    )
    route = m.approved_route(ctx)
    fields = {
        "platform": m.PLATFORM,
        "provider": "custom",
        "model": route.model,
        "base_url": route.text_base_url,
        "api_mode": route.api_mode,
    }
    request = {"model": route.model, "messages": [{"role": "user", "content": "fixture"}]}
    outputs = []

    def forward(payload):
        outputs.append(payload)
        return "transport result"

    assert run_llm_execution_middleware(request, forward, **fields) is None
    for changed in (
        {},
        {"model": "new-model"},
        {"base_url": "https://different.test/v1"},
        {"provider": "openrouter"},
        {"api_mode": "codex_responses"},
    ):
        ctx.state["binding"] = original
        turn = m.Turn(SimpleNamespace(bridge=bridge), envelope(), asyncio.Event())
        with m.turn_scope(turn):
            got = run_llm_execution_middleware(request, forward, **(fields | changed))
        assert got == (None if changed else "transport result")
        assert turn.live == (not changed)
        assert ctx.state["binding"]["phase"] == ("approval-changed" if changed else "active")
    assert outputs == [request]
    ctx.state["binding"] = original
    turn = m.Turn(SimpleNamespace(bridge=bridge), envelope(), asyncio.Event())
    image = {"type": "image_url", "image_url": {"url": "data:image/png;base64,private"}}
    with m.turn_scope(turn):
        multimodal = request | {"messages": [{"role": "user", "content": [image]}]}
        assert run_llm_execution_middleware(multimodal, forward, **fields) is None
    assert not turn.live and outputs == [request]


def test_fixture_route_matches_pinned_sdk_resolver_without_network(
    configured, monkeypatch, tmp_path
):
    import socket

    # Import the already-installed SDK without starting dependency provisioning for the test home.
    monkeypatch.setenv("HERMES_DISABLE_LAZY_INSTALLS", "1")
    from gateway.run import _resolve_gateway_model, _resolve_runtime_agent_kwargs
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override

    m, ctx, _settings, _config, _save = configured

    def forbidden(*_args, **_kwargs):
        pytest.fail("Explicit route resolution must not touch the network")

    with monkeypatch.context() as patch:
        patch.setattr(socket, "getaddrinfo", forbidden)
        patch.setattr(socket.socket, "connect", forbidden)
        token = set_hermes_home_override(tmp_path)
        try:
            approved = m.approved_route(ctx)
            runtime = _resolve_runtime_agent_kwargs()
            assert _resolve_gateway_model() == approved.model
            assert runtime["provider"] == "custom"
            assert runtime["requested_provider"] == approved.requested_provider
            assert (runtime["base_url"], runtime["api_mode"]) == (
                approved.text_base_url,
                approved.api_mode,
            )
        finally:
            reset_hermes_home_override(token)


@pytest.mark.parametrize("success", [True, False])
def test_pinned_sdk_delivery_never_interprets_reply_media(bridge_module, monkeypatch, success):
    from gateway.config import PlatformConfig
    from gateway.platform_registry import PlatformEntry, platform_registry
    from gateway.platforms import base, docker_media_paths

    m = adapter_module(bridge_module)
    platform_registry.register(
        PlatformEntry(m.PLATFORM, "Camera Path", lambda _: None, lambda: True)
    )
    adapter = m.CameraPathAdapter(PlatformConfig(), object(), object(), ("api", "key", OWNER), None)
    message = m.message_event(envelope(), OWNER, "request", [])
    payload = (
        "MEDIA:/tmp/secret.txt\n![image](https://example.test/secret.png)\n/tmp/raw.png\n"
        + "x" * 25_000
    )
    sends = []

    def forbidden(*_args, **_kwargs):
        pytest.fail("Generic response attachment parsing/staging ran for Camera Path")

    for key in (
        "extract_media",
        "extract_images",
        "extract_local_files",
        "filter_local_delivery_paths",
        "_bounded_history_media_paths_for_session",
        "ledger_attempted_final",
        "_send_image_batch",
        "send_image",
        "send_document",
        "_synthesize_auto_tts",
    ):
        monkeypatch.setattr(adapter, key, forbidden, raising=False)
    monkeypatch.setattr(base, "_strip_media_directives", forbidden)
    monkeypatch.setattr(base, "try_reply_file", forbidden)
    monkeypatch.setattr(docker_media_paths, "stage_docker_media", forbidden)

    async def handler(_event):
        return payload

    async def send(chat_id, content, **kwargs):
        assert chat_id == message.source.chat_id
        assert kwargs["metadata"]["notify"] is True
        sends.append(content)
        return base.SendResult(success=success, error=None if success else "format failed")

    adapter._message_handler = handler
    monkeypatch.setattr(adapter, "send", send)
    asyncio.run(adapter._process_message_in_task(message, "camera-path-test"))
    assert sends == [payload]


def test_inbound_annotation_never_becomes_sdk_media(bridge_module, monkeypatch):
    from gateway.config import PlatformConfig
    from gateway.platform_registry import PlatformEntry, platform_registry

    m = adapter_module(bridge_module)
    platform_registry.register(
        PlatformEntry(m.PLATFORM, "Camera Path", lambda _: None, lambda: True)
    )
    data = envelope("Please look at the attachment", annotation={"view_matrix": [1] * 16})
    data["annotation_png_base64"] = "intentionally not decoded by the adapter"
    public_message = data["message"].copy()
    data["message"]["_verified_publisher"] = OWNER
    api = SimpleNamespace(
        thread=lambda *_: {"pin": {"id": data["event"]["pin_id"]}, "messages": [public_message]}
    )
    adapter = m.CameraPathAdapter(
        PlatformConfig(),
        object(),
        api,
        ("api", "key", OWNER),
        SimpleNamespace(first_turn=lambda *_: True),
    )
    received = []
    monkeypatch.setattr(m.Turn, "permits", lambda _turn: True)
    monkeypatch.setattr(m, "safe_profile", lambda _cfg: True)
    monkeypatch.setattr(m, "exact_tool_inventory", lambda: True)

    async def handle(event):
        assert not event.media_urls and not event.media_types
        assert not event.raw_message.data.get("annotation_png_base64")
        received.append(json.loads(event.text.split("\n", 1)[1]))

    monkeypatch.setattr(adapter, "handle_message", handle)
    asyncio.run(adapter._run(data, None))
    assert received[0]["camera_and_viewport"]["view_matrix"] == [1] * 16
    assert received[0]["annotation_present"] is True
    assert received[0]["image_mode"] == "metadata-only"
    assert received[0]["image_attached"] is False


def test_shared_context_and_corrupt_config_fail_closed(configured, monkeypatch, tmp_path):
    m, ctx, _settings, config, save = configured
    assert m.gateway_approval(ctx)
    soul = tmp_path / "SOUL.md"
    soul.write_text(m.DEFAULT_SOUL_MD)
    assert m.gateway_approval(ctx)
    soul.write_text("Inherited private identity")
    assert m.gateway_approval(ctx) is None
    soul.unlink()
    monkeypatch.setenv("HERMES_PREFILL_MESSAGES_FILE", "/tmp/private.json")
    assert m.gateway_approval(ctx) is None
    monkeypatch.delenv("HERMES_PREFILL_MESSAGES_FILE")
    for key in ("memory", "gateway", "compression", "auxiliary", "prompt_caching"):
        original = config.pop(key)
        save()
        assert m.gateway_approval(ctx) is None
        config[key] = original
    save()
    assert m.gateway_approval(ctx)
    (tmp_path / "config.yaml").write_text("invalid: [")
    assert m.gateway_approval(ctx) is None
