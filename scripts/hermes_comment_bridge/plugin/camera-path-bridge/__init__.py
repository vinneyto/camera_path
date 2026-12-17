# ruff: noqa: N999 - Hermes loads this plugin from its kebab-case ID directory.
"""Owner-bound, display-only Camera Path pilot. No agent tool, injection, or HTTP route."""

import base64
import contextvars
import json
import os
import re
import socket
import socketserver
import stat
import threading
import time
from pathlib import Path

MAX = 11 * 1024 * 1024
UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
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


def validate(data):
    if (
        not isinstance(data, dict)
        or set(data)
        != {"session_id", "event", "message", "annotation_png_base64", "created_ms"}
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
        or not all(
            valid_uuid(event[k])
            for k in ("event_id", "project_id", "pin_id", "message_id")
        )
        or not isinstance(message, dict)
        or message.get("id") != event["message_id"]
        or not isinstance(message.get("text"), str)
        or not message["text"].strip()
        or bool(message.get("annotation")) != event["has_annotation"]
    ):
        raise ValueError
    png = data["annotation_png_base64"]
    if png is not None:
        if (
            not event["has_annotation"]
            or not isinstance(png, str)
            or len(png) > 8 * 1024 * 1024
        ):
            raise ValueError
        if not base64.b64decode(png, validate=True).startswith(b"\x89PNG\r\n\x1a\n"):
            raise ValueError
    return event, message


def card_for(event, message, default_language):
    text = message["text"].translate(BIDI).strip()
    opening = next(
        (line for line in text.splitlines() if any(ch.isalpha() for ch in line)), ""
    )
    cyr = sum("\u0400" <= ch <= "\u052f" for ch in opening)
    latin = sum(ch.isascii() and ch.isalpha() for ch in opening)
    lang = "ru" if cyr > latin else ("en" if latin > cyr else default_language)
    ack, annotated = ACK[lang]
    prefix = f"{ack}\n\nCamera Path • {event['project_id']} / {event['pin_id']} / {event['message_id']}\n"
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
        self.lock = threading.Lock()
        self.server = None
        self.address = None

    def _deliver(self, data):
        try:
            event, message = validate(data)
        except (ValueError, KeyError, TypeError):
            return {"ok": False, "error": "invalid_envelope"}
        with self.lock:
            binding = self.ctx.state.get("binding")
            if (
                not binding
                or data["session_id"] != binding["id"]
                or event["project_id"] != binding["project"]
            ):
                return {"ok": False, "error": "binding_mismatch"}
            if data["created_ms"] <= binding.get("since_ms", data["created_ms"]):
                return {"ok": True, "status": "discarded"}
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
        if self.server is not None:
            return
        raw = self.ctx.get_config("socket_path")
        if not isinstance(raw, str):
            raise TypeError("missing_socket")
        address = Path(raw)
        parent = address.parent.lstat()
        if (
            not address.is_absolute()
            or not stat.S_ISDIR(parent.st_mode)
            or parent.st_uid != os.getuid()
            or parent.st_mode & 0o077
        ):
            raise ValueError("unsafe_socket_directory")
        try:
            old = address.lstat()
        except FileNotFoundError:
            pass
        else:
            if not stat.S_ISSOCK(old.st_mode) or old.st_uid != os.getuid():
                raise ValueError("unsafe_socket")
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
                raw = self.rfile.read(MAX + 1)
                if not raw or len(raw) > MAX:
                    return
                result = scope.run(bridge._deliver, json.loads(raw))
                self.wfile.write(json.dumps(result).encode() + b"\n")

        server = Server(str(address), Request)
        try:
            address.chmod(0o600)
        except OSError:
            server.server_close()
            raise
        self.server, self.address = server, address
        threading.Thread(
            target=server.serve_forever, daemon=True, name="camera-path-card-bridge"
        ).start()

    def command(self, raw, *, session_id="", session_key="", platform="", source=None):
        # Control is received only from Hermes's authenticated command dispatcher. Use its
        # adapter source, not a user-provided chat ID. source.chat_id stays canonical across compaction.
        if (
            platform != "local"
            or source is None
            or not source.user_id
            or not session_id
            or not source.chat_id
            or not session_key
        ):
            return "Camera Path bridge: use the dedicated local Hermes conversation."
        parts = raw.split()
        with self.lock:
            binding = self.ctx.state.get("binding")
            same = binding and (binding["id"], binding["owner"], binding["route"]) == (
                source.chat_id,
                source.user_id,
                session_key,
            )
            if parts == ["disable"]:
                if not same:
                    return "Camera Path bridge: not enabled in this conversation."
                self.ctx.state.set("binding", None)
                return "Camera Path bridge disabled."
            if parts == ["status"] and not same:
                return "Camera Path bridge: not enabled in this conversation."
            if len(parts) in (2, 3) and parts[0] == "enable" and valid_uuid(parts[1]):
                language = parts[2] if len(parts) == 3 else "en"
                if language not in ACK:
                    return "Camera Path bridge: the pilot supports en and ru."
                if binding and (
                    not same
                    or binding["project"] != parts[1]
                    or binding["language"] != language
                ):
                    return "Camera Path bridge: disable the current binding before changing it."
                try:
                    self._listen()
                except (OSError, TypeError, ValueError):
                    return "Camera Path bridge: private socket unavailable. Binding unchanged."
                if not binding:
                    binding = {
                        "id": source.chat_id,
                        "route": session_key,
                        "owner": source.user_id,
                        "project": parts[1],
                        "language": language,
                        "since_ms": time.time_ns() // 1_000_000,
                    }
                    self.ctx.state.set("binding", binding)
            elif parts != ["status"]:
                return "Usage: /camera-path-bridge enable <project UUID> [en|ru] | status | disable"
            try:
                self._listen()  # after restart, the owner reopens the bound chat and runs status
            except (OSError, TypeError, ValueError):
                return "Camera Path bridge binding present, but private socket unavailable."
            return f"Camera Path bridge enabled for {binding['project']} in {binding['id']}."

    def close(self):
        server, address = self.server, self.address
        if server is None:
            return

        # Plugin unload may run on the gateway loop; do not make it wait on a post to that loop.
        def stop():
            server.shutdown()
            server.server_close()
            address.unlink(missing_ok=True)

        threading.Thread(target=stop, daemon=True).start()


def register(ctx):
    bridge = Bridge(ctx)
    ctx.register_command(
        "camera-path-bridge",
        bridge.command,
        description="Enable, inspect, or disable Camera Path comment cards in this chat",
        busy_policy="dispatch",
    )
    ctx.on_unload(bridge.close)
