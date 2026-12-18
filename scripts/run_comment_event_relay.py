"""Run the owner-operated Camera Path relay through a private Unix socket."""

import argparse
import base64
import fcntl
import json
import os
import re
import signal
import socket
import socketserver
import sqlite3
import stat
import struct
import subprocess
import threading
from contextlib import contextmanager
from dataclasses import dataclass
from enum import Enum
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from urllib.parse import urlsplit

import httpx
from comment_event_relay import (
    MAX_EVENT_BYTES,
    Control,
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
MAX_CONTROL_BYTES = 2048


class Settings(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    project_id: Identifier
    camera_path_url: str | None = None
    camera_path_socket: Path | None = None
    signing_secret: SecretStr = Field(min_length=32)
    read_secret: SecretStr = Field(min_length=32)
    bridge_executable: Path


@dataclass(frozen=True)
class Context:
    message: dict
    annotation: bytes | None
    publisher_username: str | None = None


class RemovedEvent(Exception):
    pass


class BridgeResult(Enum):
    # Private exit protocol of the owner-configured submit-card executable.
    LEGACY_RECEIPT = 0
    PRECLAIM_RETRY = 75
    GATEWAY_ADMITTED = 76
    GATEWAY_DISCARDED = 77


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
    image = read(route + "/annotation", MAX_IMAGE_BYTES) if event.has_annotation else None
    if image is not None and not image.startswith(PNG_MAGIC):
        raise ValueError("Invalid annotation signature")
    publisher = data.get("publisher_username")
    return Context(message, image, publisher if isinstance(publisher, str) and publisher else None)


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
        return True  # Owner disabled/rebound, or an earlier same-pin commit arrived.
    try:
        result = admit(session, row.event, context, row.created_ms, row.generation)
    except (OSError, ValueError, subprocess.SubprocessError):
        # Do not retry a call that might already have admitted work to Hermes.
        inbox.uncertain(row)
    else:
        if result is BridgeResult.PRECLAIM_RETRY:
            inbox.retry(row, current_ms(), preclaim_refused=True)
        elif result is BridgeResult.GATEWAY_DISCARDED:
            inbox.retire(row, offered=True)
        else:
            inbox.complete(row, gateway=result is BridgeResult.GATEWAY_ADMITTED)
    return True


def send_to_bridge(
    executable: Path,
    session_id: str,
    event: Event,
    context: Context,
    created_ms: int,
    generation: str,
) -> BridgeResult:
    # Forward attribution only from the scoped reader's event metadata, not message content.
    message = {key: value for key, value in context.message.items() if key != "_verified_publisher"}
    if context.publisher_username is not None:
        message["_verified_publisher"] = context.publisher_username
    payload = {
        "session_id": session_id,
        "generation": generation,
        "created_ms": created_ms,
        "event": event.model_dump(),
        "message": message,
        "annotation_png_base64": (
            base64.b64encode(context.annotation).decode("ascii")
            if context.annotation is not None
            else None
        ),
    }
    # The executable is an owner-configured, trusted adapter. Never derive it or argv from an event.
    result = subprocess.run(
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
        check=False,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        timeout=30,
    )
    try:
        return BridgeResult(result.returncode)
    except ValueError:
        raise subprocess.CalledProcessError(result.returncode, result.args) from None


class SocketServer(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True

    def get_request(self):
        sock, address = super().get_request()
        sock.settimeout(4)
        return sock, address

    def handle_error(self, request, client_address):
        # Do not emit request input or secrets from an unhandled client failure.
        return


def control_handler(inbox: Inbox):
    class ControlHandler(socketserver.StreamRequestHandler):
        def handle(self):
            # The socket is owner-private, and only the daemon's UID can issue a request.
            _, uid, _ = struct.unpack(
                "3i",
                self.request.getsockopt(
                    socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")
                ),
            )
            if uid != os.geteuid():
                return
            raw = self.rfile.readline(MAX_CONTROL_BYTES + 1)
            if not raw.endswith(b"\n") or len(raw) > MAX_CONTROL_BYTES:
                return
            try:
                result = inbox.control(Control.model_validate_json(raw))
            except ValueError:
                result = {"error": "invalid_request"}
            except sqlite3.Error:
                result = {"error": "unavailable"}
            self.wfile.write(json.dumps(result).encode() + b"\n")

    return ControlHandler


@contextmanager
def listener(path: Path, handler):
    # Called only by the process holding serve.lock. Reclaim stale sockets from killed daemons.
    try:
        old = path.lstat()
    except FileNotFoundError:
        pass
    else:
        if not stat.S_ISSOCK(old.st_mode) or old.st_uid != os.geteuid() or old.st_mode & 0o077:
            raise ValueError("Unsafe socket path")
        with socket.socket(socket.AF_UNIX) as probe:
            probe.settimeout(0.25)
            try:
                probe.connect(str(path))
            except ConnectionRefusedError:
                path.unlink()
            else:
                raise ValueError("Socket already in use")
    with SocketServer(str(path), handler) as server:
        address = path.lstat()
        path.chmod(0o600)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield
        finally:
            server.shutdown()
            try:
                current = path.lstat()
                if (current.st_dev, current.st_ino) == (address.st_dev, address.st_ino):
                    path.unlink()
            except FileNotFoundError:
                pass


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
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError("Relay settings must be an owner-private regular file")
    settings = Settings.model_validate_json(location.read_bytes())
    if (settings.camera_path_socket is None) == (settings.camera_path_url is None):
        raise ValueError("Configure exactly one Camera Path reader transport")
    if settings.camera_path_socket is not None:
        reader_directory(settings.camera_path_socket)
    else:
        url = urlsplit(settings.camera_path_url or "")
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


def reader_directory(address: Path) -> None:
    if not address.is_absolute() or address.parent.resolve() != address.parent:
        raise ValueError("Use an absolute private reader path without directory aliases")
    parent = address.parent.lstat()
    if not stat.S_ISDIR(parent.st_mode) or parent.st_uid != os.geteuid() or parent.st_mode & 0o077:
        raise ValueError("Reader socket directory must be owner-private")


class PrivateReaderTransport(httpx.HTTPTransport):
    def __init__(self, address: Path):
        self.address = address
        super().__init__(uds=str(address), trust_env=False, retries=0)

    def handle_request(self, request: httpx.Request) -> httpx.Response:
        try:
            reader_directory(self.address)
            entry = self.address.lstat()
            if (
                not stat.S_ISSOCK(entry.st_mode)
                or entry.st_uid != os.geteuid()
                or entry.st_mode & 0o077
            ):
                raise ValueError("Reader socket must be owner-private")
        except (OSError, ValueError):
            raise httpx.ConnectError(
                "Private Camera Path reader unavailable", request=request
            ) from None
        return super().handle_request(request)


def private_reader(settings: Settings) -> httpx.Client:
    address = settings.camera_path_socket
    return httpx.Client(
        base_url="http://camera-path-private"
        if address is not None
        else settings.camera_path_url or "",
        transport=PrivateReaderTransport(address) if address is not None else None,
        timeout=8,
        follow_redirects=False,
        trust_env=False,
        headers={"Authorization": "Bearer " + settings.read_secret.get_secret_value()},
    )


def serve(settings: Settings, state: Path):
    bridge = settings.bridge_executable
    if not bridge.is_absolute() or not bridge.is_file() or not os.access(bridge, os.X_OK):
        raise ValueError("Provide the absolute path to the configured Hermes bridge executable")
    if not hasattr(socket, "SO_PEERCRED"):
        raise ValueError("Private relay control requires Linux peer credentials")
    stop = threading.Event()

    def shutdown(_sig, _frame):
        stop.set()

    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)
    fd = os.open(state / "serve.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "rb+") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        inbox = Inbox(state / "inbox.sqlite3", settings.project_id)
        inbox.recover_claimed()
        with (
            listener(
                state / "events.sock",
                handler_type(inbox, settings.signing_secret.get_secret_value().encode()),
            ),
            listener(state / "control.sock", control_handler(inbox)),
            private_reader(settings) as client,
        ):
            while not stop.is_set():
                if not process_one(
                    inbox,
                    lambda event: fetch(client, event),
                    lambda session, event, context, created_ms, generation: send_to_bridge(
                        bridge, session, event, context, created_ms, generation
                    ),
                ):
                    stop.wait(0.25)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--state-dir", type=Path, required=True)
    parser.add_argument("--settings", type=Path, required=True)
    commands = parser.add_subparsers(dest="command", required=True)
    status = commands.add_parser("status")
    status.add_argument("--phases", action="store_true", help="Show transport phases separately")
    commands.add_parser("serve")
    args = parser.parse_args()
    os.umask(0o077)
    state = args.state_dir
    if not state.is_absolute():
        parser.error("The state directory must be absolute")
    try:
        if args.command == "serve":
            state.mkdir(mode=0o700, exist_ok=True)
        info = state.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
            parser.error("The state directory must be owner-private and not a symlink")
        settings = read_settings(args.settings)
        if args.command == "serve":
            serve(settings, state)
        else:
            print(
                json.dumps(
                    Inbox(state / "inbox.sqlite3", settings.project_id, initialize=False).status(
                        phases=args.phases
                    )
                )
            )
    except (OSError, ValueError, sqlite3.Error) as error:
        # Some exceptions include inputs. Never print paths/payloads/values here.
        raise SystemExit(
            f"Camera Path relay setup or runtime failed ({type(error).__name__})"
        ) from None


if __name__ == "__main__":
    main()
