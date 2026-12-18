"""Exercise Camera Path comments through a real, local-only Hermes Gateway.

Run with the pinned Hermes checkout's venv Python, ``HERMES_REPO_FOR_TEST``
pointing at its source, and ``TMPDIR`` pointing at a short private scratch path.
The Camera Path worktree needs its locked backend dependencies in backend/.venv.
"""

import asyncio
import json
import os
import sqlite3
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
from contextlib import closing, contextmanager
from pathlib import Path

from gateway_fixture import (
    AFTER_FIRST,
    AFTER_SECOND,
    DISABLED,
    FIRST,
    FIRST_REPLY,
    FIRST_VIEW,
    MEDIA_TOKEN,
    MODEL,
    MODEL_KEY,
    SECOND,
    SECOND_REPLY,
    SECOND_VIEW,
    SEPARATE,
    SEPARATE_REPLY,
    START,
    VERIFIED_MOVE_REPLY,
    comment_context,
    model_peer,
    observe_api,
)

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
PINNED = "bfc3c81caa2837c53baa6930c3c9a458b1c0acc0"
PLATFORM = "camera-path"
TOOLSET = "camera-path"
SCENE = "/scene-objects"
# This guard is confined to the scratch children. The fixed loopback provider and
# scrubbed environment also prevent any paid path if a client doesn't use Python sockets.
LOOPBACK_GUARD = """
import ipaddress
import os
import sys

scratch = os.path.realpath(os.environ["TMPDIR"])

def loopback(host):
    if host in (None, "localhost", b"localhost"):
        return True
    if isinstance(host, bytes):
        host = host.decode("ascii")
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False

def audit(event, args):
    if event == "socket.getaddrinfo" and not loopback(args[0]):
        raise PermissionError("non-loopback DNS in Gateway verification")
    if event in ("socket.connect", "socket.sendto"):
        address = args[1]
        if isinstance(address, tuple) and not loopback(address[0]):
            raise PermissionError("non-loopback socket in Gateway verification")
        if isinstance(address, (str, bytes)) and not os.path.realpath(
            os.fsdecode(address)
        ).startswith(scratch + os.sep):
            raise PermissionError("non-fixture Unix socket in Gateway verification")

sys.addaudithook(audit)
"""


def isolate_hermes(checkout, scratch):
    """Use exactly the pinned tracked source, without its .env or user-owned files."""
    source = scratch / "source"
    source.mkdir()
    env = {"PATH": "/usr/bin:/bin", "HOME": str(scratch), "GIT_CONFIG_NOSYSTEM": "1"}
    with subprocess.Popen(
        ["git", "-C", str(checkout), "archive", "--format=tar", PINNED],
        env=env,
        stdout=subprocess.PIPE,
    ) as archive:
        assert archive.stdout is not None
        with tarfile.open(fileobj=archive.stdout, mode="r|") as stream:
            stream.extractall(source, filter="data")
        assert archive.wait(timeout=20) == 0, "pinned Hermes source could not be archived"
    (scratch / "sitecustomize.py").write_text(LOOPBACK_GUARD)
    return source


def seed_scene(cp, project, upload):
    asset = upload(cp)
    result = []
    for name, position in (("Кресло", START), ("Стол", [0, 0, 5])):
        placed = project.mutate(
            "POST",
            SCENE,
            201,
            json={
                "library_asset_id": asset["id"],
                "position": position,
            },
        ).json()
        result.append(
            project.mutate("PATCH", f"{SCENE}/{placed['id']}", json={"name": name}).json()
        )
    return result


def rows(path, sql, *params):
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=5)) as db:
        return db.execute(sql, params).fetchall()


def outbox(cp):
    return rows(
        cp.directory / "db.sqlite3",
        """
        SELECT event_id, message_id, delivered_at_ms
        FROM comment_event_outbox ORDER BY project_revision
    """,
    )


def verify_pose(project, chair, table, position):
    objects = project.get(SCENE).json()
    assert {obj["id"]: obj for obj in objects} == {
        chair["id"]: {**chair, "position": position},
        table["id"]: table,
    }, "unexpected or missing scene-object mutation"


def replies(project, route):
    return project.get(route).json()["messages"]


async def wait_for(check, description, peer, timeout=30):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        assert not peer.errors, peer.errors
        if value := await asyncio.to_thread(check):
            return value
        await asyncio.sleep(0.05)
    raise AssertionError(
        f"Timed out waiting for {description} ({len(peer.requests)} model requests)"
    )


def wait_reply(project, route, index, expected, peer):
    def read_reply():
        messages = replies(project, route)
        if len(messages) <= index:
            return None
        assert len(messages) == index + 1 and messages[index]["text"] == expected, messages
        assert messages[index].get("author_kind") == "local_agent", messages[index]
        return messages[index]

    return wait_for(read_reply, f"attributed reply {expected}", peer)


def saved_session(home, assistant_text, *, count=1):
    def read():
        result = rows(
            home / "state.db",
            """
            SELECT s.id FROM sessions s JOIN messages m ON m.session_id = s.id
            WHERE s.source = ? AND m.role = 'assistant' AND m.content = ?
            GROUP BY s.id HAVING count(*) = ?
        """,
            PLATFORM,
            assistant_text,
            count,
        )
        if result:
            ((session,),) = result
            return session
        return None

    return read


def verify_observed_writes(observer, project, chair, route, separate):
    requests = observer.requests
    writes = [r for r in requests if r["method"] != "GET"]
    target = project.path + f"{SCENE}/{chair['id']}"
    assert [(r["method"], r["path"], r["status"]) for r in writes] == [
        ("PATCH", target, 200),
        ("POST", project.path + route, 201),
        ("PATCH", target, 200),
        ("POST", project.path + route, 201),
        ("POST", project.path + separate, 201),
    ], writes
    assert [r["body"] for r in writes if r["method"] == "PATCH"] == [
        {"position": AFTER_FIRST},
        {"position": AFTER_SECOND},
    ]
    assert len({r["tag"] for r in writes}) == len(writes) and all(r["tag"] for r in writes)
    for mutation, reply in ((writes[0], writes[1]), (writes[2], writes[3])):
        assert any(
            row["method"] == "GET" and row["status"] == 200 and row["path"] == project.path + SCENE
            for row in requests[requests.index(mutation) + 1 : requests.index(reply)]
        ), "scene write was not read back before the reply"


async def first_run(desc, token, cp, project, chair, table, status, home, peer, bridge, comments):
    async with bridge.browser(desc, token) as ws:
        opened = await bridge.answer(
            ws, "session.create", request_id="control", source="gui", toolsets=[]
        )
        sid = opened["session_id"]
        assert "not enabled" in await bridge.command(ws, sid, "status")
        enabled = await bridge.command(ws, sid, f"enable {project.id} ru")
        assert "enabled for" in enabled, enabled
        generation = status()["generation"]
        assert generation and status()["session_id"] == sid
        before = project.get().headers["etag"]
        body = comments.note(FIRST, position=[1, 2, 3], scene_view=FIRST_VIEW)
        saved = project.mutate("POST", comments.CREATE, 201, json=body).json()
        route = comments.pin_thread(saved["pin"]["id"])
        first_reply = await wait_reply(project, route, 1, VERIFIED_MOVE_REPLY, peer)
        first_wire = json.dumps(peer.requests[0]["messages"], ensure_ascii=False)
        assert all(
            field in first_wire
            for field in (
                project.id,
                saved["pin"]["id"],
                "view_matrix",
                "projection_matrix",
                "css_width",
            )
        )
        assert "png_base64" not in first_wire, "model received a private relay envelope"
        assert all(
            key in first_wire for key in ("metadata-only", "annotation_present", "image_attached")
        )
        user = next(
            message
            for message in reversed(peer.requests[0]["messages"])
            if message["role"] == "user"
        )
        context = comment_context(user)
        assert context["pin"]["id"] == saved["pin"]["id"]
        assert context["message"]["id"] == saved["message"]["id"]
        assert context["project_id"] == project.id
        assert context["camera_and_viewport"] == FIRST_VIEW
        assert saved["message"]["scene_view"] == FIRST_VIEW
        assert saved["message"]["annotation"] is None
        chair_sid = await wait_for(
            saved_session(home, VERIFIED_MOVE_REPLY), "first native session", peer
        )
        assert chair_sid != sid
        verify_pose(project, chair, table, AFTER_FIRST)
        assert (
            cp.request(
                "POST",
                project.path + comments.CREATE,
                201,
                json=body,
                headers={"If-Match": before},
            ).json()
            == saved
        )
        assert len(peer.requests) == 3
        assert "disabled" in await bridge.command(ws, sid, "disable")
        assert status()["generation"] is None
        declined = project.mutate(
            "POST",
            comments.CREATE,
            201,
            json=comments.note(
                DISABLED,
                position=[4, 5, 6],
            ),
        ).json()
        await wait_for(
            lambda: any(
                mid == declined["message"]["id"] and done is not None for _, mid, done in outbox(cp)
            ),
            "relay ack of disabled event",
            peer,
        )
        enabled = await bridge.command(ws, sid, f"enable {project.id} ru")
        assert "enabled for" in enabled, enabled
        resumed_generation = status()["generation"]
        assert resumed_generation not in (None, generation)
        return sid, resumed_generation, chair_sid, route, saved, first_reply, declined


async def second_run(
    desc, token, cp, project, chair, table, status, home, peer, bridge, comments, first
):
    from verify_camera_path import attachment

    sid, generation, chair_sid, route, saved, first_reply, declined = first
    async with bridge.browser(desc, token) as ws:
        assert (await bridge.answer(ws, "session.resume", session_id=sid))["session_id"] == sid
        assert saved_session(home, VERIFIED_MOVE_REPLY)() == chair_sid
        # A mutually confirmed, unchanged binding survives a clean Gateway restart.
        # Do not call status in the chat, which could hide a failed automatic restore.
        assert status()["generation"] == generation
        before = project.get().headers["etag"]
        body = comments.note(SECOND, scene_view=SECOND_VIEW)
        follow = project.mutate("POST", route, 201, json=body).json()
        assert follow["message"]["scene_view"] == SECOND_VIEW
        assert follow["message"]["annotation"] is None
        second_reply = await wait_reply(project, route, 3, VERIFIED_MOVE_REPLY, peer)
        assert (
            await wait_for(
                saved_session(home, VERIFIED_MOVE_REPLY, count=2), "resumed native session", peer
            )
            == chair_sid
        )
        verify_pose(project, chair, table, AFTER_SECOND)
        assert (
            cp.request(
                "POST",
                project.path + route,
                201,
                json=body,
                headers={"If-Match": before},
            ).json()
            == follow
        )
        separate = project.mutate(
            "POST",
            comments.CREATE,
            201,
            json=comments.note(
                SEPARATE,
                position=[7, 8, 9],
                annotation=attachment(),
            ),
        ).json()
        separate_route = comments.pin_thread(separate["pin"]["id"])
        await wait_reply(project, separate_route, 1, SEPARATE_REPLY, peer)
        isolated = await wait_for(
            saved_session(home, SEPARATE_REPLY), "second native session", peer
        )
        assert isolated not in (sid, chair_sid)
        assistant = rows(
            home / "state.db",
            """
            SELECT m.content FROM sessions s JOIN messages m ON m.session_id = s.id
            WHERE s.source = ? AND m.role = 'assistant' AND m.content IS NOT NULL
            """,
            PLATFORM,
        )
        assert all(
            text not in (FIRST_REPLY, SECOND_REPLY) and MEDIA_TOKEN not in text
            for (text,) in assistant
        ), "unprocessed model output was persisted"
        ids = [r["message"]["id"] for r in (saved, declined, follow, separate)]
        await wait_for(lambda: status()["completed"] == 3, "three relay admissions", peer)
        events = outbox(cp)
        assert [mid for _, mid, _ in events] == ids, "duplicate or agent reply emitted an event"
        assert all(done is not None for _, _, done in events), events
        disabled_route = comments.pin_thread(declined["pin"]["id"])
        assert replies(project, disabled_route) == [declined["message"]]
        assert replies(project, route) == [
            saved["message"],
            first_reply,
            follow["message"],
            second_reply,
        ]
        assert first_reply["id"] != second_reply["id"]
        assert len(peer.requests) == 7 and not peer.errors, peer.errors
        verify_pose(project, chair, table, AFTER_SECOND)
        cp.request("GET", f"/internal/comment-events/{events[0][0]}", 404, auth=False)
        return route, separate_route


def run(source, scratch):
    # Checkouts and .venvs may share installed packages, but only the archived
    # source and isolated homes are on the executable path for Hermes children.
    sys.path[:0] = [str(source), str(ROOT / "integration/tests")]
    import test_comment_threads as comments  # ty: ignore[unresolved-import]
    import verify_bridge as bridge
    from conftest import Backend  # ty: ignore[unresolved-import]
    from test_agent_cli import bootstrap, issuer  # ty: ignore[unresolved-import]
    from test_library import upload  # ty: ignore[unresolved-import]

    cp_dir = scratch / "cp"
    cp_dir.mkdir()
    # The generic integration fixture permits test-command overrides; this
    # acceptance must always use the local backend and its real setup commands.
    for key in (
        "CP_TEST_SERVER_COMMAND",
        "CP_TEST_BOOTSTRAP_COMMAND",
        "CP_TEST_EDITOR_COMMAND",
    ):
        os.environ.pop(key, None)
    cp = Backend(cp_dir)
    cp.env.update(
        HOME=str(scratch),
        TMPDIR=str(scratch),
        PYTHONNOUSERSITE="1",
        PYTHONDONTWRITEBYTECODE="1",
        PYTHONPATH=os.pathsep.join((str(scratch), str(ROOT / "backend/src"))),
    )
    home, socket_path, unused_peer, env, _ = bridge.boot_fixture(source, scratch)
    unused_peer.shutdown()
    unused_peer.server_close()
    try:
        cp.setup()
        cp.login()
        project = cp.project("Disposable Camera Path scene")
        chair, table = seed_scene(cp, project, upload)
        agent_dir = scratch / "a"
        agent_dir.mkdir(mode=0o700)
        key_file = agent_dir / "key"
        issuer_socket = scratch / "issue.sock"
        with issuer(cp, issuer_socket, os.geteuid(), allow_destructive=True):
            issued = bootstrap(cp, issuer_socket, key_file)
            assert issued.returncode == 0 and not issued.stdout and not issued.stderr, (
                "local key bootstrap failed"
            )
        assert stat.S_IMODE(key_file.stat().st_mode) == 0o600
        (key_info,) = cp.request("GET", "/api/v1/auth/api-keys").json()
        assert key_info["role"] == "agent" and key_info["allow_destructive"]
        reader_socket = scratch / "reader.sock"
        with (
            bridge.relay_fixture(
                scratch, socket_path, project=project.id, reader_socket=reader_socket
            ) as (state, signing, reader, status),
            observe_api(cp.url, project.path, key_file) as (observer, api_url),
            model_peer() as (peer, model_url),
        ):
            cp.stop()
            cp.env["CAMERA_PATH_COMMENT_EVENTS"] = json.dumps(
                {
                    "project_id": project.id,
                    "editor_username": cp.email,
                    "receiver_socket": str(state / "events.sock"),
                    "reader_socket": str(reader_socket),
                    "signing_secret": signing,
                    "read_secret": reader,
                }
            )
            cp.start()
            config = json.loads((home / "config.yaml").read_text())
            config.update(
                {
                    "model": {
                        "provider": "custom:camera-path-probe",
                        "default": MODEL,
                        "supports_vision": False,
                        "streaming": False,
                    },
                    "custom_providers": [
                        {
                            "name": "camera-path-probe",
                            "base_url": model_url + "/v1",
                            "api_key": MODEL_KEY,
                            "model": MODEL,
                            "api_mode": "chat_completions",
                            "context_length": 131072,
                        }
                    ],
                    "fallback_providers": [],
                    "agent": {"image_input_mode": "native", "max_turns": 8},
                    "memory": {"memory_enabled": False, "user_profile_enabled": False},
                    "compression": {"enabled": False},
                    "auxiliary": {
                        "title_generation": {"enabled": False},
                        "background_review": {"enabled": False},
                    },
                    "prompt_caching": {"cache_ttl": "off"},
                    "tools": {"tool_search": {"enabled": "off"}},
                    "platforms": {PLATFORM: {"enabled": True}},
                }
            )
            config["gateway"]["platforms"] = {PLATFORM: {"skip_context_files": True}}
            config["plugins"]["load_timeout_seconds"] = 45
            config["platform_toolsets"][PLATFORM] = [TOOLSET, "no_mcp"]
            config["plugins"]["entries"]["camera-path-bridge"]["settings"].update(
                mode="gateway",
                api_url=api_url,
                api_token_file=str(key_file),
                owner_user_id=cp.email,
            )
            (home / "config.yaml").write_text(json.dumps(config))
            env.update(
                OPENAI_API_KEY=MODEL_KEY,
                OPENAI_BASE_URL=model_url + "/v1",
                HERMES_MANAGED_DIR=str(scratch / "managed"),
                HERMES_DEV="1",
                PYTHONPATH=os.pathsep.join((str(scratch), str(source))),
                PYTHONNOUSERSITE="1",
            )
            with bridge.daemon(source, home, env, barrier=False) as (process, desc):
                first_pid = process.pid
                token = (home / bridge.TOKEN_PATH).read_text().strip()
                first = asyncio.run(
                    first_run(
                        desc,
                        token,
                        cp,
                        project,
                        chair,
                        table,
                        status,
                        home,
                        peer,
                        bridge,
                        comments,
                    )
                )
            with bridge.daemon(source, home, env, barrier=False) as (process, desc):
                assert process.pid != first_pid
                token = (home / bridge.TOKEN_PATH).read_text().strip()
                route, separate = asyncio.run(
                    second_run(
                        desc,
                        token,
                        cp,
                        project,
                        chair,
                        table,
                        status,
                        home,
                        peer,
                        bridge,
                        comments,
                        first,
                    )
                )
                verify_observed_writes(observer, project, chair, route, separate)
                assert key_file.read_text().strip() not in json.dumps(peer.requests), (
                    "model received the API key"
                )
            assert not cp.llm.requests, "the Camera Path app's own model was invoked"
    finally:
        cp.close()


@contextmanager
def work_directory():
    root = Path(os.environ["TMPDIR"]).resolve(strict=True)
    if os.environ.get("CP_GATEWAY_KEEP_FIXTURE") == "1":
        work = Path(tempfile.mkdtemp(prefix="cg-", dir=root))
        print(f"Isolated fixture retained: {work}", flush=True)
        yield work
    else:
        with tempfile.TemporaryDirectory(prefix="cg-", dir=root) as work:
            yield Path(work)


def main():
    assert sys.platform == "linux" and os.geteuid() > 0, "the issuer needs a non-root Linux UID"
    checkout = Path(os.environ["HERMES_REPO_FOR_TEST"]).resolve(strict=True)
    os.umask(0o077)
    with work_directory() as scratch:
        source = isolate_hermes(checkout, scratch)
        run(source, scratch)
    print(
        "PASS: real Gateway tools and replies for two text-only saved viewpoints; same chair "
        "and session across restart; annotation metadata without image; no replay or self-trigger"
    )


if __name__ == "__main__":
    main()
