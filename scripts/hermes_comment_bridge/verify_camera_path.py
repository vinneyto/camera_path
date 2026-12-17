"""Run the stock Hermes Webapp protocol probe with a real Camera Path producer and relay."""

import asyncio
import base64
import json
import os
import socket
import socketserver
import sys
import tempfile
import threading
from contextlib import contextmanager
from pathlib import Path
from uuid import UUID

from verify_bridge import (
    TOKEN_PATH,
    answer,
    boot_fixture,
    browser,
    command,
    daemon,
    relay_fixture,
    until,
)

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "integration/tests"))
from conftest import Backend
from test_comment_annotations import png
from test_comment_threads import CREATE, note, pin_thread

RU = "Проверь, пожалуйста, когда закончился бэкап."
EN = "Reference only: the light fixture is here."
DISABLED = "Do not backfill this message."
RESUMED = "New work after enabling again."
UNCONFIRMED = "No card while disable is pending."
RECOVERED = "Reference after restart and recovery."


@contextmanager
def hide_control(path):
    hidden = path.with_name("control-away.sock")
    path.rename(hidden)
    try:
        yield hidden
    finally:
        hidden.rename(path)


@contextmanager
def lose_enable_reply(path, *, commit=True):
    """Fault injection: interrupt enable before or after it reaches the actual relay."""
    with hide_control(path) as hidden:
        seen = []

        class Forward(socketserver.StreamRequestHandler):
            def handle(self):
                raw = self.rfile.readline(2048)
                op = json.loads(raw)["op"]
                if op == "enable" and not commit:
                    seen.append(json.loads(raw)["generation"])
                    return
                with socket.socket(socket.AF_UNIX) as upstream:
                    upstream.settimeout(4)
                    upstream.connect(str(hidden))
                    upstream.sendall(raw)
                    with upstream.makefile("rb") as reply:
                        payload = reply.readline(4096)
                if op == "enable":
                    seen.append(json.loads(payload)["status"]["generation"])
                else:
                    self.wfile.write(payload)

        with socketserver.UnixStreamServer(str(path), Forward) as proxy:
            path.chmod(0o600)
            thread = threading.Thread(target=proxy.serve_forever)
            thread.start()
            try:
                yield seen
            finally:
                proxy.shutdown()
                thread.join(timeout=5)
                path.unlink()


def attachment():
    return {
        "version": 1,
        "css_width": 32,
        "css_height": 32,
        "raster_width": 32,
        "raster_height": 32,
        "view_matrix": [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
        "projection_matrix": [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
        "ndc_depth": "minus_one_to_one",
        "strokes": [{"color": "#FF3300", "width_css_px": 3, "points": [[0.1, 0.2]]}],
        "png_base64": base64.b64encode(png(32, 32)).decode(),
    }


def expected_card(project, created, text, *, russian=False, annotated=False):
    ack = (
        "Комментарий из Camera Path получен."
        if russian
        else "Received your Camera Path comment."
    )
    text = f"{ack}\n\nCamera Path • {project.id} / {created['pin']['id']} / {created['message']['id']}\n│ {text}"
    return text + (
        "\n\nPrivate annotation available in Camera Path." if annotated else ""
    )


async def transcript_cards(ws, sid):
    page = await answer(ws, "session.transcript", session_id=sid)
    rows = [
        r["display_metadata"]
        for r in page["rows"]
        if (r.get("display_metadata") or {}).get("plugin_card")
    ]
    cards = {}
    for row in rows:
        descriptor = row["plugin_card"]
        assert descriptor["plugin_id"] == "camera-path-bridge"
        key = descriptor["card_id"]
        assert str(UUID(key)) == key and key not in cards
        cards[key] = row["display_text"]
    return cards


async def test_chain(desc, token, cp, project, status, control):
    async with browser(desc, token) as ws:
        opened = await answer(
            ws, "session.create", request_id="target", source="gui", toolsets=[]
        )
        other = await answer(
            ws, "session.create", request_id="other", source="gui", toolsets=[]
        )
        sid, oid = opened["session_id"], other["session_id"]
        assert "not enabled" in await command(ws, sid, "status")
        wrong = "00000000-0000-0000-0000-000000000001"
        assert "does not match" in await command(ws, sid, "enable " + wrong)
        assert status()["session_id"] is None
        enable = "enable " + project.id + " ru"
        before = status()["control_revision"]
        with lose_enable_reply(control, commit=False) as dropped:
            assert "Enable pending" in await command(ws, sid, enable)
        assert len(dropped) == 1 and status()["control_revision"] == before
        assert "bridge disabled" in await command(ws, sid, "status")
        assert status()["control_revision"] != before
        with lose_enable_reply(control) as seen:
            assert "Enable pending" in await command(ws, sid, enable)
        generation = status()["generation"]
        assert seen == [generation] and status()["session_id"] == sid
        assert "not enabled" in await command(ws, oid, "disable")
        assert "not enabled" in await command(ws, oid, "status")
        assert "before changing" in await command(ws, oid, enable)
        assert "enabled for" in await command(ws, sid, "status")
        assert "enabled for" in await command(ws, sid, enable)
        assert status()["generation"] == generation
        revision = project.get().headers["etag"]
        payload = note(RU, position=[1, 2, 3])
        created = project.mutate("POST", CREATE, 201, json=payload).json()
        route = pin_thread(created["pin"]["id"])
        annotated = project.mutate(
            "POST", route, 201, json=note(EN, annotation=attachment())
        ).json()
        assert (
            cp.request(
                "POST",
                project.path + CREATE,
                201,
                json=payload,
                headers={"If-Match": revision},
            ).json()
            == created
        )
        expected = [
            expected_card(project, created, RU, russian=True),
            expected_card(
                project, {**annotated, "pin": created["pin"]}, EN, annotated=True
            ),
        ]

        async def have_expected():
            cards = await transcript_cards(ws, sid)
            return cards if sorted(cards.values()) == sorted(expected) else None

        await until(have_expected)
        assert not await transcript_cards(ws, oid)
        assert "bridge disabled" in await command(ws, sid, "disable")
        assert status()["session_id"] is None
        project.mutate("POST", route, 201, json=note(DISABLED))
        assert "enabled for" in await command(ws, sid, enable)
        assert status()["generation"] != generation and status()["session_id"] == sid
        resumed = project.mutate("POST", route, 201, json=note(RESUMED)).json()
        expected.append(
            expected_card(project, {**resumed, "pin": created["pin"]}, RESUMED)
        )
        confirmed_cards = await until(have_expected)
        with hide_control(control):
            assert "Disable pending; local admission is off" in await command(
                ws, sid, "disable"
            )
            assert (
                status()["session_id"] == sid
            )  # Control really failed; data path is still reachable.
            project.mutate("POST", route, 201, json=note(UNCONFIRMED))

            async def uncertain():
                return (await asyncio.to_thread(status))["uncertain"] == 1

            await until(uncertain)
            assert "Disable pending" in await command(ws, sid, "status")
        assert await transcript_cards(ws, sid) == confirmed_cards
        return sid, route, created["pin"], confirmed_cards


async def verify_reopen(desc, token, sid, project, route, pin, saved, status):
    async with browser(desc, token) as ws:
        reopened = await answer(ws, "session.resume", session_id=sid)
        assert reopened["session_id"] == sid
        assert await transcript_cards(ws, sid) == saved
        recovered = await command(ws, sid, "status")
        assert (
            "bridge disabled" in recovered
            and "pending=0" in recovered
            and "uncertain=1" in recovered
        )
        assert status()["session_id"] is None
        assert "enabled for" in await command(ws, sid, "enable " + project.id + " ru")
        message = project.mutate("POST", route, 201, json=note(RECOVERED)).json()
        exact = expected_card(project, {**message, "pin": pin}, RECOVERED)

        async def delivered():
            cards = await transcript_cards(ws, sid)
            return cards if exact in cards.values() else None

        cards = await until(delivered)
        assert {k: v for k, v in cards.items() if v != exact} == saved
        assert len(cards) == len(saved) + 1


def main():
    root = Path(os.environ["HERMES_REPO_FOR_TEST"])
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix="ccp-", dir=os.environ["TMPDIR"]) as work:
        scratch = Path(work)
        cp_dir = scratch / "cp"
        cp_dir.mkdir()
        cp = Backend(cp_dir)
        home, sock, peer, env, _ = boot_fixture(root, scratch)
        try:
            cp.setup()
            cp.login()
            project = cp.project()
            reader_socket = scratch / "cp-reader.sock"
            with relay_fixture(
                scratch, sock, project=project.id, reader_socket=reader_socket
            ) as (
                state,
                signing,
                reader,
                status,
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
                with daemon(root, home, env, barrier=False) as (_, desc):
                    sid, route, pin, saved = asyncio.run(
                        test_chain(
                            desc,
                            (home / TOKEN_PATH).read_text().strip(),
                            cp,
                            project,
                            status,
                            state / "control.sock",
                        )
                    )
                    event_id = next(iter(saved))
                    probe = cp.client.get(
                        f"/internal/comment-events/{event_id}",
                        headers={"Authorization": f"Bearer {reader}"},
                    )
                    assert probe.status_code == 404
                with daemon(root, home, env, barrier=False) as (_, desc):
                    asyncio.run(
                        verify_reopen(
                            desc,
                            (home / TOKEN_PATH).read_text().strip(),
                            sid,
                            project,
                            route,
                            pin,
                            saved,
                            status,
                        )
                    )
            assert not peer.requests, (
                "Display cards must not send comment data to the model"
            )
        finally:
            cp.close()
            peer.release.set()
            peer.shutdown()
            peer.server_close()
    print(
        "PASS: real Camera Path HTTP, Unix-only private reads, authenticated chat control and recovery, exact persistent transcript, zero model calls"
    )


if __name__ == "__main__":
    main()
