"""Run with CP_TEST_COMMENT_RESEND_HTTP=1 after `npm run build` in frontend/."""

import json
import os
import socket
import sqlite3
import subprocess
import time
from contextlib import closing
from pathlib import Path

import pytest
from conftest import ROOT
from test_comment_threads import CREATE, note, pin_thread

_FRONTEND = ROOT / "frontend"


@pytest.mark.skipif(
    os.environ.get("CP_TEST_COMMENT_RESEND_HTTP") != "1",
    reason="requires a production Next build and Chromium",
)
@pytest.mark.parametrize(
    "variant",
    [
        "desktop",
        "mobile",
        "mobile-newer",
        "desktop-offline-close",
        "mobile-offline-edit",
        "mobile-offline-unchanged",
        "desktop-offline-close-fresh",
        "mobile-offline-edit-fresh",
        "mobile-offline-unchanged-fresh",
    ],
)
def test_reopened_linked_reply_resend(editor, variant):
    build_id = (_FRONTEND / ".next/BUILD_ID").read_text().strip()
    source = editor.project("Source project")
    target = editor.project("Referenced project")
    target_before = target.get()
    source.mutate(
        "POST", "/scene-objects", 201, json={"primitive": '{"type":"cube","color":"#ff8170"}'}
    )
    original = source.mutate(
        "POST", CREATE, 201, json=note("Original pin", position=[0, 0.65, 0.5])
    )
    pin = original.json()["pin"]
    path = pin_thread(pin["id"])
    before = source.get(path).json()
    output = editor.directory / "resend.json"
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    env = {
        k: os.environ[k]
        for k in ("PATH", "HOME", "LANG", "TMPDIR", "CHROMIUM", "CP_COMMENT_RESEND_EVIDENCE")
        if k in os.environ
    }
    env.update(
        NEXT_TELEMETRY_DISABLED="1",
        CAMERA_PATH_BACKEND_URL=editor.url,
        CP_COMMENT_RESEND_TOKEN=editor.token,
        CP_COMMENT_RESEND_CONFIG=json.dumps(
            {
                "origin": f"http://127.0.0.1:{port}",
                "backend": editor.url,
                "source": source.id,
                "pin": pin["id"],
                "originalMessage": original.json()["message"]["id"],
                "target": {"id": target.id, "name": target_before.json()["name"]},
                "variant": variant,
                "output": str(output),
                "database": str(editor.directory / "db.sqlite3"),
            }
        ),
    )
    with (editor.directory / "next.log").open("w") as log:
        next_server = subprocess.Popen(
            [
                "node",
                "node_modules/next/dist/bin/next",
                "start",
                "-H",
                "127.0.0.1",
                "-p",
                str(port),
            ],
            cwd=_FRONTEND,
            env=env,
            stdout=log,
            stderr=subprocess.STDOUT,
        )
        try:
            deadline = time.monotonic() + 45
            while next_server.poll() is None and time.monotonic() < deadline:
                try:
                    with socket.create_connection(("127.0.0.1", port), timeout=1):
                        break
                except OSError:
                    time.sleep(0.1)
            else:
                pytest.fail(f"Production Next did not start: {log.name}")
            subprocess.run(
                ["node", "scripts/comment-resend-http-browser.mjs"],
                cwd=_FRONTEND,
                env=env,
                check=True,
                timeout=150,
            )
        finally:
            next_server.terminate()
            try:
                next_server.wait(timeout=10)
            except subprocess.TimeoutExpired:
                next_server.kill()
                next_server.wait()

    run = json.loads(output.read_text())
    if variant.startswith(("desktop-offline-close", "mobile-offline-edit")):
        assert run["cancellation"] == {
            "posts": 0,
            "receipts": 0,
            "beforeRevision": run["postRevision"],
            "afterRevision": run["postRevision"],
        }
    else:
        assert "cancellation" not in run
    final = source.get(path)
    assert final.json() == {"pin": pin, "messages": [*before["messages"], run["message"]]}
    assert final.headers["etag"] == run["revision"]
    assert target.get().headers["etag"] == target_before.headers["etag"]
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db:
        assert db.execute(
            "SELECT id, text FROM comment_messages WHERE pin_id=? ORDER BY sequence", (pin["id"],)
        ).fetchall() == [(entry["id"], entry["text"]) for entry in final.json()["messages"]]
        assert db.execute(
            "SELECT client_message_id, message_id, expected_revision FROM comment_submissions"
            " WHERE project_id=? AND message_id<>?",
            (source.id, original.json()["message"]["id"]),
        ).fetchall() == [
            (run["clientMessageId"], run["message"]["id"], int(json.loads(run["postRevision"])))
        ]
        assert db.execute(
            "SELECT project_id FROM comment_project_links WHERE message_id=?",
            (run["message"]["id"],),
        ).fetchall() == [(target.id,)]
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
    if evidence := os.environ.get("CP_COMMENT_RESEND_EVIDENCE"):
        (Path(evidence) / f"{variant}.json").write_text(
            json.dumps({**run, "nextBuildId": build_id, "independentReceiptCount": 1}, indent=2)
            + "\n"
        )
