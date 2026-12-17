"""The relay may fetch exact events over a same-UID private Unix socket."""

import json
from http.server import BaseHTTPRequestHandler
from importlib import import_module
from pathlib import Path
from sys import path
from uuid import uuid4

import httpx
import pytest

path.insert(0, str(Path(__file__).resolve().parents[1]))
relay = import_module("run_comment_event_relay")


def settings(tmp_path, **transport):
    p = tmp_path / "settings.json"
    p.write_text(
        json.dumps(
            {
                "project_id": str(uuid4()),
                "bridge_executable": "/irrelevant-to-read-test",
                "signing_secret": "a" * 32,
                "read_secret": "b" * 32,
                **transport,
            }
        )
    )
    p.chmod(0o600)
    return relay.read_settings(p)


def test_exactly_one_private_transport(tmp_path):
    with pytest.raises(ValueError):
        settings(tmp_path)
    with pytest.raises(ValueError):
        settings(
            tmp_path,
            camera_path_url="http://127.0.0.1",
            camera_path_socket="/reader.sock",
        )
    with pytest.raises(ValueError):
        settings(tmp_path, camera_path_url="https://api.camerapath.dev")
    with pytest.raises(ValueError):
        settings(tmp_path, camera_path_socket="relative.sock")
    (tmp_path / "open").mkdir(mode=0o755)
    with pytest.raises(ValueError):
        settings(tmp_path, camera_path_socket=str(tmp_path / "open/reader.sock"))
    (tmp_path / "private").mkdir(mode=0o700)
    (tmp_path / "alias").symlink_to(tmp_path / "private", target_is_directory=True)
    with pytest.raises(ValueError):
        settings(tmp_path, camera_path_socket=str(tmp_path / "alias/reader.sock"))


def test_private_reader_reconnect(tmp_path):
    private = tmp_path / "private"
    private.mkdir(mode=0o700)
    sock = private / "reader.sock"
    conf = settings(tmp_path, camera_path_socket=str(sock))
    event = relay.Event(
        type="comment.message.created",
        version=1,
        event_id=str(uuid4()),
        project_id=conf.project_id,
        pin_id=str(uuid4()),
        message_id=str(uuid4()),
        project_revision=3,
        has_annotation=False,
    )
    expected = f"/internal/comment-events/{event.event_id}"
    observed = []

    class Reader(BaseHTTPRequestHandler):
        def do_GET(self):
            observed.append((self.path, self.headers.get("Authorization")))
            body = json.dumps(
                {
                    "event": event.model_dump(),
                    "message": {
                        "id": event.message_id,
                        "text": "Check the backup time",
                        "annotation": None,
                    },
                }
            ).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format, *args):
            return

    with relay.private_reader(conf) as client:
        with pytest.raises(httpx.ConnectError):
            relay.fetch(client, event)
        with relay.listener(sock, Reader):
            sock.chmod(0o666)
            with pytest.raises(httpx.ConnectError):
                relay.fetch(client, event)
            sock.chmod(0o600)
            assert relay.fetch(client, event).message["text"] == "Check the backup time"
        with pytest.raises(httpx.ConnectError):
            relay.fetch(client, event)
        sock.write_text("not a socket")
        with pytest.raises(httpx.ConnectError):
            relay.fetch(client, event)
    assert observed == [(expected, "Bearer " + "b" * 32)]
