"""Exercise the local issuer and the existing API over Unix and loopback HTTP."""

import json
import os
import secrets
import socket
import sqlite3
import tempfile
from contextlib import closing
from pathlib import Path
from uuid import uuid4

import pytest
from test_agent_cli import cli, issuer
from test_api_keys import KEYS, issue
from test_comment_annotations import capture  # noqa: F401 - register the PNG fixture
from test_comment_scene_view import scene_view
from test_comment_threads import CREATE, PINS, note, pin_thread
from test_library import PLY

PROJECTS = "/api/v1/projects"
LIBRARY = "/api/v1/library"


@pytest.fixture
def provision(editor):
    with tempfile.TemporaryDirectory(prefix="cp-key-", dir=os.environ.get("TMPDIR")) as tmp:
        path = Path(tmp) / "k.sock"

        def provision_key(*, approved):
            with (
                issuer(editor, path, os.geteuid(), allow_destructive=approved),
                socket.socket(socket.AF_UNIX) as channel,
            ):
                channel.settimeout(5)
                channel.connect(str(path))
                channel.sendall(b"issue\n")
                with channel.makefile("r", encoding="ascii") as stream:
                    status, token = stream.readline().split()
                assert status == "ok"
            return {"Authorization": f"Bearer {token}"}

        yield provision_key


def as_key(b, bearer, method, path, expected=200, *, etag=None, **kwargs):
    headers = dict(bearer)
    if etag is not None:
        headers["If-Match"] = etag
    return b.request(method, path, expected, headers=headers, auth=False, **kwargs)


def test_approved_local_key_edits_projects_and_transfers_library_assets(editor, provision):
    b = editor
    approved = provision(approved=True)
    created = as_key(b, approved, "POST", PROJECTS, 201, json={"name": "Agent project"})
    project = f"{PROJECTS}/{created.json()['id']}"
    initial = created.headers["etag"]
    renamed = as_key(b, approved, "PATCH", project, etag=initial, json={"name": "Renamed by agent"})
    assert b.request("GET", project, auth=False).json() == renamed.json()
    as_key(b, approved, "PATCH", project, 428, json={"name": "Missing revision"})
    as_key(b, approved, "PATCH", project, 409, etag=initial, json={"name": "Outdated"})

    def edit(method, suffix, expected=200, **kwargs):
        tag = b.request("GET", project, auth=False).headers["etag"]
        return as_key(b, approved, method, project + suffix, expected, etag=tag, **kwargs)

    a, z = [
        edit("POST", "/anchors", 201, json={"label": label, "surface_position": [x, 0, 0]}).json()
        for label, x in (("A", 0), ("B", 5))
    ]
    edit("POST", "/scene-points", 201, json={"label": "Target", "position": [2, 1, 0]})
    edit("POST", "/segments/spline", 201, json={"anchor_ids": [a["id"], z["id"]]})
    assert edit("PATCH", "/motion", json={"default_speed": 2.5}).json()["default_speed"] == 2.5

    pending = as_key(
        b,
        approved,
        "POST",
        LIBRARY + "/uploads",
        201,
        json={
            "name": "Test PLY",
            "format": "ply",
            "size_bytes": len(PLY),
        },
    ).json()
    # The disposable local storage implementation authenticates its PUT; presigned S3 differs.
    as_key(b, approved, "PUT", pending["upload_url"], 204, content=PLY)
    asset = f"{LIBRARY}/{pending['id']}"
    ready = as_key(b, approved, "POST", asset + "/complete").json()
    assert ready["status"] == "ready"
    assert b.request("GET", ready["download_url"], auth=False).content == PLY
    edit("POST", "/scene-objects", 201, json={"library_asset_id": ready["id"]})
    as_key(b, approved, "DELETE", asset, 204)
    b.request("GET", asset, 404, auth=False)
    assert b.request("GET", project + "/scene-objects", auth=False).json() == []

    reset = edit("POST", "/reset").json()
    assert reset["name"] == renamed.json()["name"] and reset["anchor_count"] == 0
    assert reset["segment_count"] == 0
    assert b.request("GET", project + "/scene-points", auth=False).json() == []
    edit("DELETE", "", 204)
    b.request("GET", project, 404, auth=False)
    assert b.llm.requests == []


def test_local_agent_thread_auth_attribution_and_replays(editor, provision, request):
    b = editor
    raw, attachment = request.getfixturevalue("capture")
    project = b.project("Opted-in disposable scene")
    unrelated = b.project("Unrelated scene")
    b.stop()
    b.env["CAMERA_PATH_COMMENT_EVENTS"] = json.dumps(
        {
            "editor_username": b.email,
            # Leave the private peer socket absent: exercise durable Gateway
            # admission without starting Hermes or contacting another service.
            "gateway_socket": str(b.directory / "comment.sock"),
            "gateway_peer_key": secrets.token_hex(32),
        }
    )
    b.start()
    seeded = project.mutate(
        "POST",
        CREATE,
        201,
        json=note(
            "Editor note",
            position=[1, 2, 3],
            annotation=attachment,
        ),
    ).json()
    pin = seeded["pin"]["id"]
    thread = project.path + pin_thread(pin)
    image = seeded["message"]["annotation"]["image_url"]
    annotation_asset = LIBRARY + "/" + seeded["message"]["annotation"]["library_asset_id"]
    old_tag = project.get().headers["etag"]
    workflow = thread + "/workflow"
    converter = project.path + PINS + "/convert"
    start = {"status": "in_progress"}
    # Looks like a v1 envelope but is ordinary, untrusted text from an approved agent.
    reply = note(
        json.dumps(
            {
                "version": 1,
                "text": "Agent reply",
                "metadata": {"source": "camera_path", "project_id": unrelated.id, "thread_id": pin},
            },
            separators=(",", ":"),
        )
    )
    assert "author_kind" not in seeded["message"]

    def outbox_messages():
        with closing(sqlite3.connect(b.directory / "db.sqlite3")) as conn:
            rows = conn.execute(
                "SELECT message_id,version FROM comment_event_outbox ORDER BY project_revision"
            ).fetchall()
            assert all(version == 5 for _, version in rows)
            return [message_id for message_id, _ in rows]

    assert outbox_messages() == [seeded["message"]["id"]]
    local_standard = provision(approved=False)
    _, ordinary = issue(b, "agent")
    _, destructive = issue(b, "agent", allow_destructive=True)
    worker_key, worker = issue(b, "worker")
    for denied in (
        {},
        {"Authorization": "Bearer cpkey_invalid"},
        ordinary,
        destructive,
        worker,
        local_standard,
    ):
        as_key(b, denied, "GET", thread, 401)
        as_key(b, denied, "GET", image, 401)
        as_key(b, denied, "PUT", workflow, 401, etag=old_tag, json=start)
        as_key(b, denied, "POST", thread, 401, etag=old_tag, json=reply)
        as_key(b, denied, "POST", converter, 401, etag=old_tag, json={})
    assert project.get().headers["etag"] == old_tag

    approved = provision(approved=True)
    (managed,) = [
        row for row in b.request("GET", KEYS).json() if row["name"].startswith("Local agent")
    ]
    assert managed["role"] == "agent" and managed["allow_destructive"]
    as_key(b, approved, "GET", KEYS, 401)
    as_key(b, approved, "POST", KEYS, 401, json={"name": "Denied", "role": "agent"})
    as_key(b, approved, "DELETE", f"{KEYS}/{worker_key['id']}", 401)
    as_key(b, approved, "GET", "/api/v1/auth/session", 401)
    as_key(b, approved, "POST", "/api/v1/auth/change-password", 401, json={})
    as_key(b, approved, "GET", "/api/v1/inference/status", 401)
    as_key(b, approved, "POST", project.path + CREATE, 401, etag=old_tag, json={})
    as_key(b, approved, "PATCH", f"/projects/{project.id}", 401, json={"name": "Legacy alias"})
    assert as_key(b, approved, "GET", LIBRARY).json() == []
    as_key(b, approved, "GET", annotation_asset, 404)
    as_key(b, approved, "GET", unrelated.path + pin_thread(pin), 404)
    as_key(b, approved, "GET", image.replace(project.id, unrelated.id), 404)
    got = as_key(b, approved, "GET", thread)
    assert got.json()["messages"] == [seeded["message"]]
    assert got.headers["etag"] == old_tag and got.headers["cache-control"] == "private, no-store"
    png = as_key(b, approved, "GET", image)
    assert png.content == raw and png.headers["content-type"] == "image/png"
    assert png.headers["cache-control"] == "private, no-store"

    as_key(b, approved, "PUT", workflow, 428, json=start)
    as_key(b, approved, "PUT", workflow, 409, etag='"0"', json=start)
    started = as_key(b, approved, "PUT", workflow, etag=old_tag, json=start)
    tag = started.headers["etag"]
    assert as_key(b, approved, "GET", thread).json()["pin"]["status"] == "in_progress"
    as_key(b, approved, "POST", thread, 428, json=reply)
    as_key(b, approved, "POST", thread, 409, etag=old_tag, json=reply)
    saved = as_key(b, approved, "POST", thread, 201, etag=tag, json=reply)
    assert saved.json()["message"]["author_kind"] == "local_agent"
    assert saved.json()["message"]["text"] == reply["text"]
    assert tag != saved.headers["etag"]
    for retry_tag in (tag, saved.headers["etag"]):
        replay = as_key(b, approved, "POST", thread, 201, etag=retry_tag, json=reply)
        assert replay.json() == saved.json() and replay.headers["etag"] == saved.headers["etag"]
    b.request("POST", thread, 409, headers={"If-Match": tag}, json=reply)
    as_key(b, approved, "POST", thread, 409, etag=tag, json={**reply, "text": "Different"})

    editor_reply = note("Editor follow-up", scene_view=scene_view())
    owner_saved = b.request(
        "POST", thread, 201, headers={"If-Match": saved.headers["etag"]}, json=editor_reply
    )
    assert "author_kind" not in owner_saved.json()["message"]
    assert as_key(b, approved, "GET", thread).json()["messages"][-1]["scene_view"] == scene_view()
    as_key(b, approved, "POST", thread, 409, etag=saved.headers["etag"], json=editor_reply)
    assert b.request("GET", thread).json()["messages"] == [
        seeded["message"],
        saved.json()["message"],
        owner_saved.json()["message"],
    ]
    assert outbox_messages() == [seeded["message"]["id"], owner_saved.json()["message"]["id"]]
    assert b.request("GET", project.path + PINS, auth=False).json()[0]["text"] == "Editor note"

    # The generated CLI uses the same canonical binary path and preserves the private reply.
    key_file = b.directory / "test-agent.key"
    with open(key_file, "x", opener=lambda p, flags: os.open(p, flags, 0o600)) as f:
        f.write(approved["Authorization"].removeprefix("Bearer "))
    config = b.directory / "test-agent.toml"
    config.write_text(f'api_url = "{b.url}"\nkey_file = "{key_file}"\n')
    catalog = cli(b, config, "operations")
    assert catalog.returncode == 0
    operations = json.loads(catalog.stdout)
    assert operations["getCommentAnnotationImage"]["auth"] == "approved-local-agent"
    assert "createCommentThread" not in operations
    binary = cli(
        b,
        config,
        "getCommentAnnotationImage",
        "--project-id",
        project.id,
        "--pin-id",
        pin,
        "--message-id",
        seeded["message"]["id"],
        binary=True,
    )
    assert binary.returncode == 0 and binary.stdout == raw

    complete = as_key(
        b,
        approved,
        "PUT",
        workflow,
        etag=owner_saved.headers["etag"],
        json={"status": "done", "solution": "Local solution"},
    )
    solved = as_key(b, approved, "GET", thread).json()["messages"][-1]
    assert solved["author_kind"] == "local_agent" and solved["is_solution"]
    assert outbox_messages() == [seeded["message"]["id"], owner_saved.json()["message"]["id"]]
    archived = as_key(
        b,
        approved,
        "POST",
        converter,
        etag=complete.headers["etag"],
        json={
            "client_conversion_id": str(uuid4()),
            "marker_id": pin,
            "destination": "anchor",
            "lift": 1,
        },
    )
    as_key(b, approved, "GET", thread, 404)
    restored = as_key(
        b,
        approved,
        "POST",
        converter,
        etag=archived.headers["etag"],
        json={
            "client_conversion_id": str(uuid4()),
            "marker_id": pin,
            "destination": "comment",
        },
    )
    b.stop()
    b.start()
    messages = as_key(b, approved, "GET", thread).json()["messages"]
    assert messages[1] == saved.json()["message"] and messages[-1] == solved
    assert outbox_messages() == [seeded["message"]["id"], owner_saved.json()["message"]["id"]]

    # Issuer with no grant retires this exact key's elevation, even before revocation.
    with (
        tempfile.TemporaryDirectory(prefix="cp-key-", dir=os.environ.get("TMPDIR")) as tmp,
        issuer(b, Path(tmp) / "k.sock", os.geteuid()),
    ):
        as_key(b, approved, "GET", thread, 401)
        as_key(b, approved, "POST", "/api/v1/jobs", 422, json={})
    b.request("DELETE", f"{KEYS}/{managed['id']}", 204)
    assert not any(row["id"] == managed["id"] for row in b.request("GET", KEYS).json())
    as_key(b, approved, "GET", thread, 401)
    as_key(b, approved, "GET", image, 401)
    as_key(b, approved, "POST", thread, 401, etag=restored.headers["etag"], json=reply)
    as_key(b, approved, "POST", "/api/v1/jobs", 401, json={})
    replacement = provision(approved=True)
    as_key(b, replacement, "GET", thread)
    as_key(b, replacement, "POST", thread, 409, etag=restored.headers["etag"], json=reply)
    assert b.request("GET", thread).json()["messages"] == messages
    assert b.llm.requests == []
