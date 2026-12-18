"""Exercise the isolated Camera Path server with the real private Unix relay."""

import base64
import json
import os
import secrets
import socket
import subprocess
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4

from conftest import ROOT
from test_comment_annotations import capture  # noqa: F401 - register the existing replay fixture
from test_comment_threads import CREATE, note, pin_thread


def until(check, timeout=14):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = check()
        if value:
            return value
        time.sleep(0.06)
    raise AssertionError("Camera Path relay condition was not reached")


@contextmanager
def running(command, log):
    with log.open("wb") as output:
        process = subprocess.Popen(command, stdout=output, stderr=output)
        try:
            yield process
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=12)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=5)


def test_committed_comments_reach_opted_in_relay(editor, request, tmp_path):
    raw, attachment = request.getfixturevalue("capture")
    project, unrelated = editor.project(), editor.project()
    stale = project.get().headers["etag"]
    # The producer and relay must share the same local Unix directory, with no public listener.
    scratch = Path(os.environ.get("TMPDIR") or tmp_path.parent)
    with tempfile.TemporaryDirectory(prefix="cpe-", dir=scratch) as tmp:
        root = Path(tmp)
        state = root / "state"
        settings_path = root / "settings.json"
        sink = root / "record-bridge"
        records_path = root / "received.ndjson"
        python = ROOT / "backend/.venv/bin/python"
        sink.write_text(
            f"#!{python}\nimport sys\nfrom pathlib import Path\n"
            f'with Path({str(records_path)!r}).open("a") as out:\n'
            '    out.write(sys.stdin.read() + "\\n")\n'
        )
        sink.chmod(0o700)
        signing, reader = secrets.token_hex(32), secrets.token_hex(32)
        project_id = project.path.rsplit("/", 1)[1]
        settings_path.write_text(
            json.dumps(
                {
                    "project_id": project_id,
                    "camera_path_url": editor.url,
                    "signing_secret": signing,
                    "read_secret": reader,
                    "bridge_executable": str(sink),
                }
            )
        )
        settings_path.chmod(0o600)
        command = [
            str(python),
            str(ROOT / "scripts/run_comment_event_relay.py"),
            "--state-dir",
            str(state),
            "--settings",
            str(settings_path),
        ]

        def ctl(op, **fields):
            with socket.socket(socket.AF_UNIX) as channel:
                channel.settimeout(4)
                channel.connect(str(state / "control.sock"))
                channel.sendall(
                    json.dumps({"op": op, "project_id": project_id, **fields}).encode() + b"\n"
                )
                with channel.makefile("rb") as reply:
                    return json.loads(reply.readline())["status"]

        def enable(session):
            return ctl(
                "enable",
                session_id=session,
                generation=uuid4().hex,
                expected=ctl("status")["control_revision"],
            )

        def records():
            if not records_path.exists():
                return []
            return [json.loads(line) for line in records_path.read_text().splitlines() if line]

        with running([*command, "serve"], editor.directory / "comment-relay.log") as relay:
            event_socket = state / "events.sock"
            until((state / "control.sock").is_socket)
            assert relay.poll() is None
            assert ctl("status")["session_id"] is None
            editor.stop()
            editor.env["CAMERA_PATH_COMMENT_EVENTS"] = json.dumps(
                {
                    "project_id": project_id,
                    "editor_username": editor.email,
                    "receiver_socket": str(event_socket),
                    "signing_secret": signing,
                    "read_secret": reader,
                }
            )
            editor.start()
            before = project.mutate(
                "POST", CREATE, 201, json=note("Ignore this older note", position=[1, 0, 0])
            )
            assert before.headers["etag"] != stale
            enabled = enable("fixture-hermes-webui-session")
            assert enabled["session_id"] == "fixture-hermes-webui-session"
            # This asks for something unrelated to comments or the scene.
            text = "Проверь, пожалуйста, когда завершилось резервное копирование."
            payload = note(text, position=[2, 0, 0])
            etag = project.get().headers["etag"]
            submitted = project.mutate("POST", CREATE, 201, json=payload).json()
            thread = pin_thread(submitted["pin"]["id"])
            reply = "This object is just a reference; no scene edits requested."
            annotated = project.mutate(
                "POST", thread, 201, json=note(reply, annotation=attachment)
            ).json()
            assert (
                editor.request(
                    "POST", project.path + CREATE, 201, json=payload, headers={"If-Match": etag}
                ).json()
                == submitted
            )
            unrelated.mutate(
                "POST", CREATE, 201, json=note("Not the bound project", position=[0, 1, 0])
            )
            accepted = until(lambda: rows if len(rows := records()) >= 2 else None)
            assert len(accepted) == 2
            assert until(lambda: ctl("status").get("completed") == 2)
            by_message = {row["message"]["id"]: row for row in accepted}
            assert set(by_message) == {submitted["message"]["id"], annotated["message"]["id"]}
            first = by_message[submitted["message"]["id"]]
            second = by_message[annotated["message"]["id"]]
            assert {row["session_id"] for row in accepted} == {"fixture-hermes-webui-session"}
            assert {row["generation"] for row in accepted} == {enabled["generation"]}
            assert {row["message"]["_verified_publisher"] for row in accepted} == {editor.email}
            assert all(editor.email not in json.dumps(row["event"]) for row in accepted)
            assert editor.email not in json.dumps(submitted)
            assert first["message"]["text"] == text and first["annotation_png_base64"] is None
            assert (
                second["message"]["text"] == reply
                and base64.b64decode(second["annotation_png_base64"]) == raw
            )
            assert (
                second["message"]["annotation"]["projection_matrix"]
                == attachment["projection_matrix"]
            )
            private = "/internal/comment-events/" + second["event"]["event_id"]
            assert editor.client.get(
                private, headers={"Authorization": f"Bearer {editor.token}"}
            ).status_code in {401, 404}
            assert (
                editor.client.get(
                    project.path + thread, headers={"Authorization": f"Bearer {reader}"}
                ).status_code
                == 401
            )
            assert (
                ctl(
                    "disable",
                    generation=enabled["generation"],
                    expected=enabled["control_revision"],
                )["session_id"]
                is None
            )
            project.mutate("POST", thread, 201, json=note("Ignore while disabled"))
            assert enable("other-fixture-session")["session_id"] == "other-fixture-session"
            after = project.mutate(
                "POST", thread, 201, json=note("Visible after enabling again")
            ).json()
            final = until(lambda: rows if len(rows := records()) >= 3 else None)
            assert len(final) == 3
            assert final[-1]["message"]["id"] == after["message"]["id"]
            assert final[-1]["session_id"] == "other-fixture-session"
            assert until(lambda: ctl("status")["completed"] == 3)
            active = ctl("status")
            duplicate = subprocess.run([*command, "serve"], capture_output=True, timeout=5)
            assert duplicate.returncode != 0 and ctl("status") == active
            relay.kill()  # No socket cleanup on abrupt relay restart.
            relay.wait(timeout=5)

        def reconnected():
            try:
                return ctl("status")
            except (FileNotFoundError, ConnectionRefusedError):
                return None

        with running([*command, "serve"], editor.directory / "comment-relay-restarted.log"):
            assert until(reconnected) == active
            project.mutate("POST", thread, 201, json=note("Visible after relay restart"))
            assert until(lambda: ctl("status")["completed"] == 4)
            assert len(records()) == 4 and records()[-1]["generation"] == active["generation"]
