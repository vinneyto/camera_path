"""Boundary tests for the Camera Path platform at the pinned Hermes SDK."""

import asyncio
import importlib.util
import json
import sys
from pathlib import Path
from uuid import UUID, uuid4

import pytest

PLUGIN = Path(__file__).resolve().parents[1] / "hermes_comment_bridge/plugin/camera-path-bridge"
PROJECT, PIN, MESSAGE, EVENT = (str(uuid4()) for _ in range(4))
OWNER = "owner@example.test"
GENERATION = uuid4().hex
APPROVAL = "v1:" + "a" * 64


@pytest.fixture
def bridge_module(monkeypatch):
    name = "camera_path_bridge_under_test"
    spec = importlib.util.spec_from_file_location(name, PLUGIN / "__init__.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    monkeypatch.setitem(sys.modules, name, module)
    spec.loader.exec_module(module)
    return module


class State(dict):
    def set(self, key, value):
        self[key] = value


class Context:
    def __init__(self, mode="gateway"):
        self.state = State()
        self.mode = mode

    def get_config(self, key, default=None):
        return self.mode if key == "mode" else default


def binding():
    return {
        "id": "control",
        "route": "agent:main:local:dm:control",
        "owner": "local-owner",
        "phase": "active",
        "project": PROJECT,
        "generation": GENERATION,
        "since_ms": 1,
        "language": "en",
    }


def envelope(text="/stop", *, annotation=None):
    return {
        "session_id": "control",
        "generation": GENERATION,
        "created_ms": 2,
        "event": {
            "type": "comment.message.created",
            "version": 1,
            "event_id": EVENT,
            "project_id": PROJECT,
            "pin_id": PIN,
            "message_id": MESSAGE,
            "project_revision": 2,
            "has_annotation": annotation is not None,
        },
        "message": {"id": MESSAGE, "text": text, "annotation": annotation},
        "annotation_png_base64": None,
    }


def test_mode_switch_cannot_reopen_original_binding(bridge_module):
    ctx = Context("cards")
    ctx.state["binding"] = binding()  # exactly the legacy shape, no mode field
    assert bridge_module.Bridge(ctx).get_binding()["phase"] == "active"
    ctx.mode = "gateway"
    assert bridge_module.Bridge(ctx).get_binding()["phase"] == "mode-changed"
    ctx.mode = "cards"
    assert bridge_module.Bridge(ctx).get_binding()["phase"] == "mode-changed"
    assert ctx.state["binding"]["generation"] == GENERATION


def adapter_module(bridge_module):
    pytest.importorskip(
        "gateway.platforms.base", reason="run with the pinned Hermes SDK on PYTHONPATH"
    )
    return importlib.import_module(f"{bridge_module.__name__}.platform_adapter")


def test_receipt_survives_restart_and_duplicate_message_identity(bridge_module, tmp_path):
    m = adapter_module(bridge_module)
    journal = tmp_path / "claims.sqlite3"
    assert m.Receipts(journal).claim(EVENT, PROJECT, PIN, MESSAGE)
    assert not m.Receipts(journal).claim(EVENT, PROJECT, PIN, MESSAGE)
    assert not m.Receipts(journal).claim(str(uuid4()), PROJECT, PIN, MESSAGE)
    assert m.Receipts(journal).claim(str(uuid4()), PROJECT, PIN, str(uuid4()))
    assert journal.stat().st_mode & 0o777 == 0o600


def test_context_uses_matching_server_record_and_no_other_camera(bridge_module):
    m = adapter_module(bridge_module)
    old_camera = {"view_matrix": [99] * 16, "css_width": 200}
    camera = {
        "view_matrix": [1] * 16,
        "projection_matrix": [2] * 16,
        "css_width": 600,
        "css_height": 500,
        "ndc_depth": "zero_to_one",
        "image_url": "private",
    }
    data = envelope(annotation=camera)
    thread = {
        "pin": {"id": PIN, "position": [1, 2, 3]},
        "messages": [
            {"id": str(uuid4()), "text": "Earlier", "annotation": old_camera},
            data["message"],
            {"id": str(uuid4()), "text": "Future note"},
        ],
    }
    first = m.turn_text(data, thread, include_history=True)
    followup = m.turn_text(data, thread, include_history=False)
    assert "/stop" in first and "Earlier" in first and "Earlier" not in followup
    assert "Future note" not in first and "private" not in first
    parsed = json.loads(first.split("\n", 1)[1])["camera_and_viewport"]
    assert parsed["view_matrix"] == camera["view_matrix"]
    assert parsed["projection_matrix"] == camera["projection_matrix"]
    assert parsed["css_width"] == 600
    thread["messages"][1] = {**data["message"], "annotation": None}
    assert m.turn_text(data, thread, include_history=False) is None
    plain = envelope()
    thread["messages"][1] = plain["message"]
    assert "view_matrix" not in m.turn_text(plain, thread, include_history=False)
    thread["messages"][1]["author_kind"] = "local_agent"
    assert m.turn_text(plain, thread, include_history=False) is None


def test_send_time_view_is_independent_of_annotation_and_checked_against_private_record(
    bridge_module,
):
    m = adapter_module(bridge_module)
    identity = [int(i % 5 == 0) for i in range(16)]
    view = {
        "version": 1,
        "css_width": 500,
        "css_height": 400,
        "raster_width": 1000,
        "raster_height": 800,
        "view_matrix": identity,
        "projection_matrix": identity,
        "ndc_depth": "minus_one_to_one",
    }
    annotation = {**view, "css_width": 700, "image_url": "private"}
    data = envelope(annotation=annotation)
    data["message"]["scene_view"] = view
    thread = {
        "pin": {"id": PIN},
        "messages": [{**data["message"], "scene_view": {**view, "ignored_field": "private"}}],
    }
    payload = json.loads(m.turn_text(data, thread, include_history=False).split("\n", 1)[1])
    assert payload["camera_and_viewport"] == view
    assert payload["annotation_present"] and not payload["image_attached"]
    thread["messages"][0]["scene_view"] = {**view, "css_width": 501}
    assert m.turn_text(data, thread, include_history=False) is None
    thread["messages"][0]["scene_view"] = None
    assert m.turn_text(data, thread, include_history=False) is None

    for changed in ({"version": True}, {"raster_width": 5000}, {"css_height": None}):
        assert m.send_time_view({"scene_view": {**view, **changed}}) is None


def test_native_route_isolated_and_literal(bridge_module):
    from gateway.platform_registry import PlatformEntry, platform_registry
    from gateway.session import build_session_key

    m = adapter_module(bridge_module)
    platform_registry.register(
        PlatformEntry(m.PLATFORM, "Camera Path", lambda _: None, lambda: True)
    )
    event = m.message_event(envelope(), OWNER, "/stop", [])
    assert not event.internal and not event.allow_gateway_control and event.get_command() is None
    assert event.source.user_id == OWNER
    assert build_session_key(event.source) == build_session_key(
        m.message_event(envelope("another message"), OWNER, "another message", []).source
    )
    for key in ("pin_id", "project_id"):
        other = envelope()
        other["event"][key] = str(uuid4())
        assert build_session_key(event.source) != build_session_key(
            m.message_event(other, OWNER, "other", []).source
        )


def test_tool_schema_names_and_stable_reply_id(bridge_module):
    m = adapter_module(bridge_module)
    assert {"camera_path_list_scene_objects", "camera_path_move_scene_object"} == m.TOOL_NAMES
    rid = m.reply_id(PROJECT, PIN, MESSAGE)
    assert rid == str(UUID(rid))
    assert m.reply_id(PROJECT, PIN, MESSAGE) == rid
    assert m.reply_id(PROJECT, PIN, str(uuid4())) != rid


def test_scene_tools_reject_ambient_execution_or_foreign_arguments(bridge_module):
    m = adapter_module(bridge_module)
    api = object()
    bridge = bridge_module.Bridge(Context())
    tools = m.SceneTools(bridge, api)
    assert "error" in json.loads(asyncio.run(tools.list_objects({})))
    assert "error" in json.loads(
        asyncio.run(
            tools.move_object(
                {
                    "project_id": PROJECT,
                    "object_id": str(uuid4()),
                    "position": [1, 2, 3],
                    "etag": '"1"',
                }
            )
        )
    )


def test_tool_guard_checks_runtime_message_not_just_plugin_context(bridge_module):
    from types import SimpleNamespace

    from gateway.session_context import clear_session_vars, set_session_vars

    m = adapter_module(bridge_module)
    api, bridge = object(), bridge_module.Bridge(Context())
    tools = m.SceneTools(bridge, api)
    data = envelope()
    turn = m.Turn(
        SimpleNamespace(bridge=bridge, api=api, settings=("api", "key", OWNER)),
        data,
        asyncio.Event(),
    )
    with m.turn_scope(turn):
        for actor, message, expected in (
            (OWNER, str(uuid4()), False),
            ("other", MESSAGE, False),
            (OWNER, MESSAGE, True),
        ):
            tokens = set_session_vars(
                platform=m.PLATFORM,
                chat_id=m.route(PROJECT, PIN),
                message_id=message,
                actor_id=actor,
                session_key=f"agent:test:camera-path:dm:{m.route(PROJECT, PIN)}",
            )
            try:
                assert (tools.turn() is not None) is expected
                assert tools.pre_tool_call(tool_name="terminal")["action"] == "block"
                assert (tools.pre_tool_call(tool_name=m.LIST) is None) is expected
            finally:
                clear_session_vars(tokens)


def test_gateway_permission_requires_current_relay_and_local_generation(bridge_module, monkeypatch):
    ctx = Context()
    ctx.state["binding"] = {**binding(), "mode": "gateway", "approval": APPROVAL}
    bridge = bridge_module.Bridge(ctx)
    monkeypatch.setattr(bridge, "_gateway_approval", lambda: APPROVAL)
    status = {"generation": GENERATION, "session_id": "control", "enabled_since_ms": 1}
    monkeypatch.setattr(bridge, "_relay", lambda *_: status)
    data = envelope()
    assert bridge.gateway_permitted(data)
    status["generation"] = uuid4().hex
    assert not bridge.gateway_permitted(data)
    status["generation"] = GENERATION
    bridge._save(bridge.get_binding(), "disabling")
    assert not bridge.gateway_permitted(data)


def test_profile_refuses_default_tool_search_even_with_exact_base_toolsets(
    bridge_module, monkeypatch
):
    m = adapter_module(bridge_module)
    monkeypatch.setattr(m, "_get_platform_tools", lambda *_: {m.TOOLSET})
    cfg = {"platform_toolsets": {m.PLATFORM: list(m.SELECT)}, "model": {"streaming": False}}
    assert m.profile_error(cfg) == "set tools.tool_search.enabled to off in this dedicated profile"
    cfg.update(
        tools={"tool_search": {"enabled": "off"}},
        gateway={"platforms": {m.PLATFORM: {"skip_context_files": True}}},
        memory={"memory_enabled": False, "user_profile_enabled": False},
        compression={"enabled": False},
        auxiliary={"title_generation": {"enabled": False}, "background_review": {"enabled": False}},
        prompt_caching={"cache_ttl": "off"},
    )
    assert m.profile_error(cfg) is None
    cfg["platform_toolsets"][m.PLATFORM].append("terminal")
    assert m.profile_error(cfg) is not None


def test_restart_reopens_only_mutually_confirmed_active_gateway_listener(
    bridge_module, monkeypatch
):
    ctx = Context()
    ctx.state["binding"] = {**binding(), "mode": "gateway", "approval": APPROVAL}
    bridge = bridge_module.Bridge(ctx)
    monkeypatch.setattr(bridge, "_gateway_approval", lambda: APPROVAL)
    calls = []
    remote = {
        "generation": GENERATION,
        "session_id": "control",
        "enabled_since_ms": 1,
        **dict.fromkeys(bridge_module.COUNTS, 0),
    }

    def relay(op, project):
        assert (op, project) == ("status", PROJECT)
        return remote

    monkeypatch.setattr(bridge, "_relay", relay)
    monkeypatch.setattr(bridge, "_listen", lambda: calls.append("listen"))
    bridge.restore_gateway_listener()
    assert calls == ["listen"]
    remote["generation"] = uuid4().hex
    with pytest.raises(bridge_module.RelayControlError):
        bridge.restore_gateway_listener()
    bridge._save(bridge.get_binding(), "mode-changed")
    bridge.restore_gateway_listener()
    assert calls == ["listen"]


def test_scoped_turn_never_repeats_a_forwarded_move_or_unconfirmed_reply(
    bridge_module, monkeypatch, tmp_path
):
    from gateway.config import PlatformConfig
    from gateway.session_context import clear_session_vars, set_session_vars

    m = adapter_module(bridge_module)
    if not (PLUGIN / "scene_api.py").is_file():
        pytest.skip("SceneAPI is required")
    from importlib import import_module

    api_error = import_module(f"{bridge_module.__name__}.scene_api").SceneAPIError
    obj = str(uuid4())
    data = envelope("Move the chair")
    write_calls = []

    class Scene:
        def thread(self, project, pin):
            assert (project, pin) == (PROJECT, PIN)
            return {"pin": {"id": PIN}, "messages": [data["message"]]}

        def list_objects(self, project):
            assert project == PROJECT
            return {"etag": '"2"', "objects": [{"id": obj, "position": [0, 0, 0]}]}

        def move_object(self, project, object_id, position, etag, permitted):
            with permitted(True) as granted:
                if not granted:
                    raise api_error("forbidden")
                write_calls.append((project, object_id, position, etag))
            raise api_error("held")  # The worker can't tell whether the move committed.

        def reply(self, project, pin, client_id, text, permitted):
            with permitted(True) as granted:
                if not granted:
                    raise api_error("forbidden")
                write_calls.append((project, pin, client_id, text))
            raise api_error("held")

    async def drive():
        ctx = Context()
        ctx.state["binding"] = {**binding(), "mode": "gateway", "approval": APPROVAL}
        bridge = bridge_module.Bridge(ctx)
        monkeypatch.setattr(bridge, "_gateway_approval", lambda: APPROVAL)
        monkeypatch.setattr(
            bridge,
            "_relay",
            lambda *_: {
                "generation": GENERATION,
                "session_id": "control",
                "enabled_since_ms": 1,
            },
        )
        api = Scene()
        adapter = m.CameraPathAdapter(
            PlatformConfig(),
            bridge,
            api,
            ("api", "key", OWNER),
            m.Receipts(tmp_path / "claims.sqlite3"),
        )
        bridge.gateway = adapter
        adapter.loop = asyncio.get_running_loop()
        adapter.accepting = True
        monkeypatch.setattr(adapter, "same_settings", lambda: True)
        turn = m.Turn(adapter, data, asyncio.Event())
        tools = m.SceneTools(bridge, api)
        call = {"object_id": obj, "position": [1, 2, 3], "etag": '"2"'}
        tokens = set_session_vars(
            platform=m.PLATFORM, chat_id=m.route(PROJECT, PIN), message_id=MESSAGE, actor_id=OWNER
        )
        try:
            with m.turn_scope(turn):
                assert json.loads(await tools.list_objects({}))["etag"] == '"2"'
                assert json.loads(await tools.move_object(call)) == {"error": "held"}
                assert json.loads(await tools.move_object(call)) == {
                    "error": "scene_move_already_attempted"
                }
                chat = m.route(PROJECT, PIN)
                assert not (await adapter.send(chat, "not final", MESSAGE)).success
                assert not (
                    await adapter.send(
                        m.route(PROJECT, str(uuid4())), "wrong pin", MESSAGE, {"notify": True}
                    )
                ).success
                output = m.transform_llm_output(platform=m.PLATFORM, response_text="reply")
                assert (await adapter.send(chat, output, MESSAGE, {"notify": True})).error == "held"
                assert not (await adapter.send(chat, output, MESSAGE, {"notify": True})).success
            bridge._save(bridge.get_binding(), "disabling")
            with m.turn_scope(m.Turn(adapter, data, asyncio.Event())):
                assert json.loads(await tools.move_object(call)) == {"error": "permission_revoked"}
                assert not (
                    await adapter.send(chat, "late reply", MESSAGE, {"notify": True})
                ).success
        finally:
            clear_session_vars(tokens)

    asyncio.run(drive())
    assert write_calls == [
        (PROJECT, obj, [1, 2, 3], '"2"'),
        (
            PROJECT,
            PIN,
            m.reply_id(PROJECT, PIN, MESSAGE),
            "The change to the object's position could not be verified.",
        ),
    ]
