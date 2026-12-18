# ruff: noqa: N999 - Hermes loads this plugin from its kebab-case ID directory.
"""Shared, owner-bound private transport and controls for cards or Gateway."""

import base64
import contextvars
import json
import os
import re
import socket
import socketserver
import stat
import struct
import threading
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4

MAX = 11 * 1024 * 1024
CONTROL_REPLY_BYTES = 4096
DISABLE_SEND_WAIT_SECONDS = 1.0
UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
TOKEN = re.compile(r"[0-9a-f]{32}")
APPROVAL = re.compile(r"v1:[0-9a-f]{64}")
SESSION = re.compile(r"[A-Za-z0-9_-]{1,128}")
COUNTS = ("pending", "claimed", "uncertain", "completed", "discarded", "failed")
EVENT_KEYS = {
    "type",
    "version",
    "event_id",
    "project_id",
    "pin_id",
    "message_id",
    "project_revision",
    "has_annotation",
}
BIDI = str.maketrans(
    "", "", "\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069"
)
ACK = {
    "en": (
        "Received your Camera Path comment.",
        "Private annotation available in Camera Path.",
    ),
    "ru": (
        "Комментарий из Camera Path получен.",
        "Закрытая аннотация доступна в Camera Path.",
    ),
}


def valid_uuid(value):
    return isinstance(value, str) and UUID.fullmatch(value) is not None


def matches(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def private_address(raw):
    if not isinstance(raw, str) or not Path(raw).is_absolute():
        raise ValueError("missing_private_socket")
    address = Path(raw)
    parent = address.parent.lstat()
    if not stat.S_ISDIR(parent.st_mode) or parent.st_uid != os.geteuid() or parent.st_mode & 0o077:
        raise ValueError("unsafe_socket_directory")
    return address


def private_socket(address):
    info = address.lstat()
    if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise ValueError("unsafe_private_socket")
    return info.st_dev, info.st_ino


class RelayControlError(Exception):
    pass


def validate_status(status, project):
    if not isinstance(status, dict) or set(status) != {
        "project_id",
        "control_revision",
        "generation",
        "session_id",
        "enabled_since_ms",
        *COUNTS,
    }:
        raise ValueError("invalid_relay_status")
    g, sid, timestamp = (status[k] for k in ("generation", "session_id", "enabled_since_ms"))
    if (
        status["project_id"] != project
        or not matches(TOKEN, status["control_revision"])
        or not all(type(status[k]) is int and status[k] >= 0 for k in COUNTS)
        or not (
            (g is None and sid is None and timestamp is None)
            or (
                matches(TOKEN, g)
                and matches(SESSION, sid)
                and type(timestamp) is int
                and timestamp >= 0
            )
        )
    ):
        raise ValueError("invalid_relay_status")
    return status


def validate(data):
    if (
        not isinstance(data, dict)
        or set(data)
        != {
            "session_id",
            "generation",
            "event",
            "message",
            "annotation_png_base64",
            "created_ms",
        }
        or not matches(TOKEN, data["generation"])
        or not matches(SESSION, data["session_id"])
        or type(data["created_ms"]) is not int
        or data["created_ms"] < 0
    ):
        raise ValueError
    event, message = data["event"], data["message"]
    if (
        not isinstance(event, dict)
        or set(event) != EVENT_KEYS
        or event["type"] != "comment.message.created"
        or type(event["version"]) is not int
        or event["version"] != 1
        or type(event["project_revision"]) is not int
        or event["project_revision"] < 0
        or type(event["has_annotation"]) is not bool
        or not all(valid_uuid(event[k]) for k in ("event_id", "project_id", "pin_id", "message_id"))
        or not isinstance(message, dict)
        or message.get("id") != event["message_id"]
        or not isinstance(message.get("text"), str)
        or not message["text"].strip()
        or bool(message.get("annotation")) != event["has_annotation"]
    ):
        raise ValueError
    png = data["annotation_png_base64"]
    if png is not None:
        if not event["has_annotation"] or not isinstance(png, str) or len(png) > 8 * 1024 * 1024:
            raise ValueError
        if not base64.b64decode(png, validate=True).startswith(b"\x89PNG\r\n\x1a\n"):
            raise ValueError
    return event, message


def card_for(event, message, default_language):
    text = message["text"].translate(BIDI).strip()
    opening = next((line for line in text.splitlines() if any(ch.isalpha() for ch in line)), "")
    cyr = sum("\u0400" <= ch <= "\u052f" for ch in opening)
    latin = sum(ch.isascii() and ch.isalpha() for ch in opening)
    lang = "ru" if cyr > latin else ("en" if latin > cyr else default_language)
    ack, annotated = ACK[lang]
    prefix = (
        f"{ack}\n\nCamera Path • {event['project_id']} / "
        f"{event['pin_id']} / {event['message_id']}\n"
    )
    suffix = f"\n\n{annotated}" if event["has_annotation"] else ""
    # Quote display data on every line. No directives or markup interpretation are requested.
    quote = "│ " + text.replace("\n", "\n│ ")
    size = 2000 - len(prefix) - len(suffix)
    if len(quote) > size:
        quote = quote[: size - 1] + "…"
    return {"id": event["event_id"], "text": prefix + quote + suffix}


class Server(socketserver.UnixStreamServer):
    def get_request(self):
        sock, address = super().get_request()
        sock.settimeout(4)
        return sock, address

    def handle_error(self, request, client_address):
        pass  # never dump the staged input


class Bridge:
    def __init__(self, ctx):
        self.ctx = ctx
        self.lock = threading.RLock()
        self._control_lock = threading.Lock()
        self._sends_changed = threading.Condition(self.lock)
        self._gateway_sends = 0
        self.mode = ctx.get_config("mode", "cards")
        self.gateway = None
        self.closed = False
        self.server = None
        self.address = None
        self.socket_identity = None

    def get_binding(self):
        with self.lock:
            binding = self.ctx.state.get("binding")
            if not binding or binding.get("phase") in (
                "disabled",
                "disabling",
                "mode-changed",
                "approval-changed",
            ):
                return binding
            # A pre-mode binding is a card binding. A transition is sticky even if the
            # operator switches back; only the original owner may release the generation.
            if binding.get("mode", "cards") != self.ctx.get_config("mode", "cards"):
                return self._save(binding, "mode-changed")
            if binding.get("mode") == "gateway" and (
                not matches(APPROVAL, binding.get("approval"))
                or binding["approval"] != self._gateway_approval()
            ):
                return self._save(binding, "approval-changed")
            return binding

    def _gateway_approval(self):
        from .platform_adapter import gateway_approval

        return gateway_approval(self.ctx)

    def allows(self, data):
        binding = self.get_binding()
        return bool(
            not self.closed
            and self.ctx.get_config("mode", "cards") == self.mode
            and binding
            and binding.get("mode", "cards") == self.mode
            and binding.get("phase") == "active"
            and data["generation"] == binding["generation"]
            and data["session_id"] == binding["id"]
            and data["event"]["project_id"] == binding["project"]
        )

    def gateway_permitted(self, data):
        return self._gateway_check(data)

    @contextmanager
    def claim_gateway_write(self, data, claim, *, sending):
        def claim_send():
            if not claim():
                return False
            # Register atomically with the final local gate check, before entering HTTP.
            if sending:
                self._gateway_sends += 1
            return True

        granted = self._gateway_check(data, claim_send)
        try:
            yield granted
        finally:
            if granted and sending:
                with self._sends_changed:
                    self._gateway_sends -= 1
                    if not self._gateway_sends:
                        self._sends_changed.notify_all()

    def _gateway_check(self, data, claim=None):
        with self.lock:
            if not self.allows(data):
                return False
        try:
            state = self._relay("status", data["event"]["project_id"])
        except RelayControlError:
            return False
        with self.lock:
            binding = self.get_binding()
            if not (
                binding
                and self.allows(data)
                and state["generation"] == data["generation"]
                and state["session_id"] == data["session_id"]
                and state["enabled_since_ms"] == binding["since_ms"]
                and data["created_ms"] > state["enabled_since_ms"]
            ):
                return False
            return claim is None or claim()

    def restore_gateway_listener(self):
        # A normal restart may reopen an unchanged, mutually confirmed *active* gate.
        # This path never enables the relay or turns a pending/old-mode binding active.
        with self.lock:
            binding = self.get_binding()
            if not binding or binding.get("phase") != "active" or binding.get("mode") != "gateway":
                return
            relay = self._relay("status", binding["project"])
            self._confirmed_enable(binding, relay)

    def _deliver(self, data):
        try:
            event, message = validate(data)
        except (ValueError, KeyError, TypeError):
            return {"ok": False, "error": "invalid_envelope"}
        with self.lock:
            if not self.allows(data):
                return {"ok": False, "error": "binding_mismatch"}
            binding = self.get_binding()
            if data["created_ms"] <= binding["since_ms"]:
                return {"ok": True, "status": "discarded"}
            if self.mode == "gateway":
                # This lane never calls the display-card dispatch or the control chat's router.
                if self.gateway is None:
                    return {"ok": False, "error": "gateway_unavailable"}
                return self.gateway.submit(data)
            result = self.ctx.post_card(
                card_for(event, message, binding["language"]),
                session_key=binding["route"],
            )
        if result.get("ok") is True:
            return {"ok": True, "status": result["status"]}
        return {
            "ok": False,
            "error": result.get("error", "refused"),
            "certain": result.get("certain", True),
        }

    def _listen(self):
        if self.mode == "gateway" and (self.gateway is None or not self.gateway.available):
            raise ValueError("camera_path_gateway_unavailable")
        if self.server is not None:
            if self.address is None or private_socket(self.address) != self.socket_identity:
                raise ValueError("private_card_socket_changed")
            return
        address = private_address(self.ctx.get_config("socket_path"))
        try:
            private_socket(address)
        except FileNotFoundError:
            pass
        else:
            with socket.socket(socket.AF_UNIX) as probe:
                probe.settimeout(0.2)
                try:
                    probe.connect(str(address))
                except ConnectionRefusedError:
                    address.unlink()
                else:
                    raise ValueError("socket_already_active")
        bridge = self
        scope = contextvars.copy_context()

        class Request(socketserver.StreamRequestHandler):
            def handle(self):
                if bridge.mode == "gateway":
                    _, uid, _ = struct.unpack(
                        "3i",
                        self.request.getsockopt(
                            socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")
                        ),
                    )
                    if uid != os.geteuid():
                        return
                raw = self.rfile.read(MAX + 1)
                if not raw or len(raw) > MAX:
                    return
                result = scope.run(bridge._deliver, json.loads(raw))
                self.wfile.write(json.dumps(result).encode() + b"\n")

        server = Server(str(address), Request)
        try:
            address.chmod(0o600)
            self.socket_identity = private_socket(address)
        except (OSError, ValueError):
            server.server_close()
            raise
        self.server, self.address = server, address
        threading.Thread(
            target=server.serve_forever, daemon=True, name="camera-path-comment-bridge"
        ).start()

    def _relay(self, op, project, **fields):
        try:
            address = private_address(self.ctx.get_config("relay_control_socket_path"))
            private_socket(address)
            with socket.socket(socket.AF_UNIX) as channel:
                channel.settimeout(2)
                channel.connect(str(address))
                _, uid, _ = struct.unpack(
                    "3i",
                    channel.getsockopt(
                        socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")
                    ),
                )
                if uid != os.geteuid():
                    raise ValueError("wrong_relay_uid")
                channel.sendall(
                    json.dumps({"op": op, "project_id": project, **fields}).encode() + b"\n"
                )
                with channel.makefile("rb") as reply:
                    raw = reply.readline(CONTROL_REPLY_BYTES + 1)
            if not raw.endswith(b"\n") or len(raw) > CONTROL_REPLY_BYTES:
                raise ValueError("invalid_relay_reply")
            response = json.loads(raw)
            if response == {"error": "wrong_project"}:
                raise RelayControlError("project does not match the configured relay")
            if response == {"error": "conflict"}:
                raise RelayControlError("relay changed during control; retry from this chat")
            if not isinstance(response, dict) or set(response) != {"status"}:
                raise ValueError("invalid_relay_reply")
            return validate_status(response["status"], project)
        except (OSError, ValueError, AttributeError) as exc:
            raise RelayControlError("private relay state unconfirmed") from exc

    @staticmethod
    def _summary(relay):
        counts = ", ".join(f"{name}={relay[name]}" for name in COUNTS)
        return f" Relay deliveries: {counts}. Uncertain deliveries are not retried."

    def _save(self, binding, phase, **extra):
        binding = {**binding, **extra, "phase": phase}
        self.ctx.state.set("binding", binding)
        return binding

    def _finish_disable(self, binding, relay=None):
        # Keep the owner binding until the relay is off and registered sends have exited.
        if relay is None:
            relay = self._relay("status", binding["project"])
        if relay["generation"] not in (None, binding["generation"]):
            raise RelayControlError("relay has a different binding; it was not changed")
        relay = self._relay(
            "disable",
            binding["project"],
            generation=binding["generation"],
            expected=relay["control_revision"],
        )
        if relay["generation"] is not None:
            raise RelayControlError("relay disable was not confirmed")
        # wait_for releases the local gate lock so in-flight workers can retire their
        # tickets. The control lock still serializes owner commands until this returns.
        if not self._sends_changed.wait_for(
            lambda: not self._gateway_sends, DISABLE_SEND_WAIT_SECONDS
        ):
            raise RelayControlError("a Camera Path HTTP send is still in flight")
        self._save(binding, "disabled")
        return relay

    def _listener_error(self):
        if self.mode == "gateway" and (self.gateway is None or not self.gateway.available):
            return "dedicated Camera Path Gateway unavailable; check its profile and logs"
        return "private card socket unavailable"

    def _confirmed_enable(self, binding, relay):
        if binding.get("mode") == "gateway" and (
            not matches(APPROVAL, binding.get("approval"))
            or binding["approval"] != self._gateway_approval()
        ):
            self._save(binding, "approval-changed")
            raise RelayControlError("approval changed; disable in the originally bound chat")
        if (
            relay["generation"] != binding["generation"]
            or relay["session_id"] != binding["id"]
            or (
                binding.get("phase") == "active"
                and relay["enabled_since_ms"] != binding["since_ms"]
            )
        ):
            raise RelayControlError(
                "relay binding does not match; use disable to close this binding"
            )
        try:
            self._listen()  # Also re-arms a card listener when its control chat reopens.
        except (OSError, ValueError) as exc:
            raise RelayControlError(self._listener_error()) from exc
        if binding.get("phase") != "active":
            self._save(binding, "active", since_ms=relay["enabled_since_ms"])
        return (
            f"Camera Path bridge enabled for {binding['project']} in {binding['id']}."
            + self._summary(relay)
        )

    def _start_enable(self, binding, relay):
        if relay["generation"] is not None:
            raise RelayControlError("relay already has a binding; it was not changed")
        if binding.get("mode") == "gateway":
            approval = self._gateway_approval()
            if (
                not matches(APPROVAL, approval)
                or self.gateway is None
                or not self.gateway.same_settings()
            ):
                raise RelayControlError(
                    "verify the dedicated profile and approved publisher and model route"
                )
            binding = {**binding, "approval": approval}
        try:
            self._listen()
        except (OSError, ValueError) as exc:
            raise RelayControlError(self._listener_error()) from exc
        binding = self._save(binding, "enabling", generation=uuid4().hex)
        relay = self._relay(
            "enable",
            binding["project"],
            generation=binding["generation"],
            session_id=binding["id"],
            expected=relay["control_revision"],
        )
        return self._confirmed_enable(binding, relay)

    def command(self, raw, *, session_id="", session_key="", platform="", source=None):
        # These identities come from the authenticated dispatcher, not the command's arguments.
        if (
            platform != "local"
            or source is None
            or not source.user_id
            or not session_id
            or not matches(SESSION, source.chat_id)
            or not session_key
        ):
            return "Camera Path bridge: use the dedicated local Hermes conversation."
        parts = raw.split()
        enable = len(parts) in (2, 3) and parts[0] == "enable" and valid_uuid(parts[1])
        language = parts[2] if enable and len(parts) == 3 else "en"
        if not enable and parts not in (["status"], ["disable"]):
            return "Usage: /camera-path-bridge enable <project UUID> [en|ru] | status | disable"
        if language not in ACK:
            return "Camera Path bridge: the pilot supports en and ru."
        with self._control_lock, self.lock:
            try:
                return self._command(parts, enable, language, source, session_key)
            except RelayControlError as exc:
                try:
                    binding = self.ctx.state.get("binding") or {}
                except (OSError, RuntimeError, ValueError):
                    return (
                        "Camera Path bridge: local state could not be verified. "
                        "Retry status in this chat."
                    )
                phase = binding.get("phase")
                prefix = {
                    "enabling": "Enable pending; local admission is paused",
                    "disabling": "Disable pending; local admission is off",
                }.get(phase, "Control not confirmed")
                retry = (
                    "Retry status in the bound chat"
                    if phase and phase != "disabled"
                    else "Check the private relay and retry"
                )
                return f"Camera Path bridge: {prefix} ({exc}). {retry}."
            except (OSError, RuntimeError, ValueError):
                return (
                    "Camera Path bridge: local state could not be verified. "
                    "Retry status in this chat."
                )

    def _command(self, parts, enable, language, source, session_key):
        binding = self.get_binding()
        phase = binding.get("phase", "legacy") if binding else "disabled"
        same = binding and (binding["id"], binding["owner"], binding["route"]) == (
            source.chat_id,
            source.user_id,
            session_key,
        )
        if not enable and not same:
            return "Camera Path bridge: not enabled in this conversation."
        if (
            enable
            and phase != "disabled"
            and (not same or binding["project"] != parts[1] or binding["language"] != language)
        ):
            return "Camera Path bridge: disable the current binding before changing it."
        if parts == ["disable"] and phase != "disabled":
            binding = self._save(
                binding,
                "disabling",
                generation=binding.get("generation") or uuid4().hex,
            )
            return "Camera Path bridge disabled." + self._summary(self._finish_disable(binding))
        if phase == "disabling":
            return "Camera Path bridge disabled." + self._summary(self._finish_disable(binding))
        if phase == "mode-changed":
            return (
                "Camera Path bridge: mode changed; run disable in the originally bound chat, "
                "then enable afresh."
            )
        if phase == "approval-changed":
            return (
                "Camera Path bridge: gateway approval is missing or changed; run disable in the "
                "originally bound chat, review the publisher and model route, then enable afresh."
            )
        if phase == "legacy":
            return (
                "Camera Path bridge: legacy binding is inactive. "
                "Run disable in this chat before enabling."
            )

        project = parts[1] if enable else binding["project"]
        relay = self._relay("status", project)
        if phase == "enabling" and relay["generation"] is None:
            # Nothing landed yet. Fence the ambiguous request before releasing/retrying the binding.
            binding = self._save(binding, "disabling")
            relay = self._finish_disable(binding, relay)
            phase = "disabled"
        if phase == "disabled":
            if enable:
                return self._start_enable(
                    {
                        "id": source.chat_id,
                        "route": session_key,
                        "owner": source.user_id,
                        "project": project,
                        "language": language,
                        "mode": self.mode,
                    },
                    relay,
                )
            if relay["generation"] is not None:
                return "Camera Path bridge: disabled in this chat; relay has a different binding."
            return "Camera Path bridge disabled (not enabled)." + self._summary(relay)
        return self._confirmed_enable(binding, relay)

    def close(self):
        self.closed = True
        server, address, identity = self.server, self.address, self.socket_identity
        if server is None or address is None:
            return

        # Plugin unload may run on the gateway loop; do not make it wait on a post to that loop.
        def stop():
            server.shutdown()
            server.server_close()
            try:
                if private_socket(address) == identity:
                    address.unlink()
            except (OSError, ValueError):
                pass

        threading.Thread(target=stop, daemon=True).start()


def register(ctx):
    bridge = Bridge(ctx)
    # Persist a cutover even if the new mode's profile/configuration later refuses to start.
    bridge.get_binding()
    ctx.register_command(
        "camera-path-bridge",
        bridge.command,
        description="Enable, inspect, or disable the owner-bound Camera Path comment bridge",
        busy_policy="dispatch",
    )
    ctx.on_unload(bridge.close)
    if bridge.mode == "gateway":
        from .platform_adapter import register_gateway

        register_gateway(ctx, bridge)
    elif bridge.mode != "cards":
        raise ValueError("camera-path-bridge mode must be cards or gateway")
