"""Run the owner-operated Camera Path relay through a private Unix socket."""

import argparse
import base64
import json
import os
import re
import signal
import socketserver
import sqlite3
import stat
import subprocess
import threading
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from urllib.parse import urlsplit

import httpx
from comment_event_relay import (
    MAX_EVENT_BYTES,
    Event,
    Identifier,
    Inbox,
    current_ms,
    receive,
)
from pydantic import BaseModel, ConfigDict, Field, SecretStr

MAX_RECORD_BYTES = 2_000_000
MAX_IMAGE_BYTES = 6 * 1024 * 1024
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"


class Settings(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    project_id: Identifier
    camera_path_url: str
    signing_secret: SecretStr = Field(min_length=32)
    read_secret: SecretStr = Field(min_length=32)
    bridge_executable: Path


@dataclass(frozen=True)
class Context:
    message: dict
    annotation: bytes | None


class RemovedEvent(Exception):
    pass


def fetch(client: httpx.Client, event: Event) -> Context:
    route = f"/internal/comment-events/{event.event_id}"

    def read(path, limit):
        with client.stream("GET", path) as response:
            if response.status_code in {404, 410}:
                raise RemovedEvent
            response.raise_for_status()
            raw = bytearray()
            for block in response.iter_bytes():
                raw.extend(block)
                if len(raw) > limit:
                    raise ValueError("Event response exceeds the allowed size")
        return bytes(raw)

    data = json.loads(read(route, MAX_RECORD_BYTES))
    message = data["message"]
    if (
        Event.model_validate(data["event"]) != event
        or message["id"] != event.message_id
        or not isinstance(message.get("text"), str)
        or bool(message.get("annotation")) != event.has_annotation
    ):
        raise ValueError("Event response does not match the delivery")
    image = (
        read(route + "/annotation", MAX_IMAGE_BYTES) if event.has_annotation else None
    )
    if image is not None and not image.startswith(PNG_MAGIC):
        raise ValueError("Invalid annotation signature")
    return Context(message, image)


def process_one(inbox: Inbox, get_context, admit) -> bool:
    row = inbox.next_pending(current_ms())
    if row is None:
        return False
    try:
        context = get_context(row.event)
    except RemovedEvent:
        inbox.retire(row)
        return True
    except (httpx.HTTPError, ValueError, TypeError, KeyError):
        inbox.retry(row, current_ms())
        return True
    session = inbox.claim(row)
    if session is None:
        return True  # Operator disabled/rebound while the private read was in flight.
    try:
        admit(session, row.event, context, row.created_ms)
    except (OSError, ValueError, subprocess.SubprocessError):
        # Do not retry a call that might already have admitted work to Hermes.
        inbox.uncertain(row)
    else:
        inbox.complete(row)
    return True


def send_to_bridge(
    executable: Path, session_id: str, event: Event, context: Context, created_ms: int
):
    payload = {
        "session_id": session_id,
        "created_ms": created_ms,
        "event": event.model_dump(),
        "message": context.message,
        "annotation_png_base64": (
            base64.b64encode(context.annotation).decode("ascii")
            if context.annotation is not None
            else None
        ),
    }
    # The executable is an owner-configured, trusted adapter. Never derive it or argv from an event.
    subprocess.run(
        [executable],
        env={
            "PATH": "/usr/bin:/bin",
            **(
                {"CP321_HERMES_SOCKET": os.environ["CP321_HERMES_SOCKET"]}
                if "CP321_HERMES_SOCKET" in os.environ
                else {}
            ),
        },
        input=json.dumps(payload, ensure_ascii=False),
        text=True,
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        timeout=30,
    )


class SocketServer(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True

    def get_request(self):
        sock, address = super().get_request()
        sock.settimeout(4)
        return sock, address

    def handle_error(self, request, client_address):
        # Do not emit request input or secrets from an unhandled client failure.
        return


def handler_type(inbox: Inbox, secret: bytes):
    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            if self.path != "/camera-path/events":
                self.reply(404)
                return
            if (
                self.headers.get("Transfer-Encoding")
                or len(self.headers.get_all("Content-Length", [])) != 1
            ):
                self.reply(400)
                return
            length = self.headers["Content-Length"]
            if not re.fullmatch(r"[0-9]{1,10}", length):
                self.reply(400)
                return
            size = int(length)
            if size > MAX_EVENT_BYTES:
                self.reply(413)
                return
            body = self.rfile.read(size)
            if len(body) != size:
                self.reply(400)
                return
            try:
                names = (
                    "X-Camera-Path-Timestamp",
                    "X-Camera-Path-Event-Created-Ms",
                    "X-Camera-Path-Signature",
                )
                if any(len(self.headers.get_all(name, [])) != 1 for name in names):
                    self.reply(401)
                    return
                answer = receive(
                    inbox,
                    secret,
                    body,
                    {name: self.headers[name] for name in names},
                    now_ms=current_ms(),
                )
            except sqlite3.Error:
                answer = 503
            self.reply(answer)

        def reply(self, answer):
            self.send_response(answer)
            self.send_header("Content-Length", "0")
            self.end_headers()

        def log_message(self, format, *args):
            return

    return Handler


def read_settings(location: Path) -> Settings:
    info = location.lstat()
    if (
        not stat.S_ISREG(info.st_mode)
        or info.st_uid != os.getuid()
        or info.st_mode & 0o077
    ):
        raise ValueError("Relay settings must be an owner-private regular file")
    settings = Settings.model_validate_json(location.read_bytes())
    url = urlsplit(settings.camera_path_url)
    if (
        url.scheme not in {"http", "https"}
        or url.hostname not in {"127.0.0.1", "::1"}
        or url.username is not None
        or url.password is not None
        or url.path not in {"", "/"}
        or url.query
        or url.fragment
    ):
        raise ValueError("Use an exact loopback Camera Path origin")
    read_secret = settings.read_secret.get_secret_value()
    if (
        not re.fullmatch(r"[!-~]{32,}", read_secret)
        or settings.signing_secret.get_secret_value() == read_secret
    ):
        raise ValueError("Expected distinct signing and bearer secrets")
    return settings


def serve(settings: Settings, inbox: Inbox, socket_path: Path):
    bridge = settings.bridge_executable
    if (
        not bridge.is_absolute()
        or not bridge.is_file()
        or not os.access(bridge, os.X_OK)
    ):
        raise ValueError(
            "Provide the absolute path to the configured Hermes bridge executable"
        )
    stop = threading.Event()
    with SocketServer(
        str(socket_path),
        handler_type(inbox, settings.signing_secret.get_secret_value().encode()),
    ) as server:
        address = socket_path.lstat()
        listener = threading.Thread(target=server.serve_forever, daemon=True)

        def shutdown(_sig, _frame):
            stop.set()

        signal.signal(signal.SIGTERM, shutdown)
        signal.signal(signal.SIGINT, shutdown)
        listener.start()
        try:
            with httpx.Client(
                base_url=settings.camera_path_url,
                timeout=8,
                follow_redirects=False,
                trust_env=False,
                headers={
                    "Authorization": "Bearer " + settings.read_secret.get_secret_value()
                },
            ) as client:
                while not stop.is_set():
                    if not process_one(
                        inbox,
                        lambda event: fetch(client, event),
                        lambda session, event, context, created_ms: send_to_bridge(
                            bridge, session, event, context, created_ms
                        ),
                    ):
                        stop.wait(0.25)
        finally:
            server.shutdown()
            try:
                current = socket_path.lstat()
                if (current.st_dev, current.st_ino) == (address.st_dev, address.st_ino):
                    socket_path.unlink()
            except FileNotFoundError:
                pass


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--state-dir", type=Path, required=True)
    parser.add_argument("--settings", type=Path, required=True)
    commands = parser.add_subparsers(dest="command", required=True)
    enable = commands.add_parser("enable")
    enable.add_argument("--session", required=True)
    for name in ("status", "disable", "serve"):
        commands.add_parser(name)
    args = parser.parse_args()
    os.umask(0o077)
    state = args.state_dir
    if not state.is_absolute():
        parser.error("The state directory must be absolute")
    state.mkdir(mode=0o700, exist_ok=True)
    info = state.lstat()
    if (
        not stat.S_ISDIR(info.st_mode)
        or info.st_uid != os.getuid()
        or info.st_mode & 0o077
    ):
        parser.error("The state directory must be owner-private and not a symlink")
    try:
        settings = read_settings(args.settings)
        inbox = Inbox(state / "inbox.sqlite3", settings.project_id)
        if args.command == "serve":
            serve(settings, inbox, state / "events.sock")
            return
        if args.command == "enable":
            inbox.bind(args.session)
        if args.command == "disable":
            inbox.disable()
        print(json.dumps(inbox.status()))
    except (OSError, ValueError, sqlite3.Error) as error:
        # Some exceptions include inputs. Never print paths/payloads/values here.
        raise SystemExit(
            f"Camera Path relay setup or runtime failed ({type(error).__name__})"
        ) from None


if __name__ == "__main__":
    main()
