"""Run the stock Hermes Webapp protocol probe with a real Camera Path producer and relay."""

import asyncio
import base64
import json
import os
import secrets
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from pathlib import Path

from verify_bridge import (
    TOKEN_PATH,
    answer,
    boot_fixture,
    browser,
    command,
    daemon,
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


@contextmanager
def relay_for(cp, project, scratch, hermes_socket):
    relay_dir = scratch / "r"
    config = scratch / "r.json"
    signing, reader = secrets.token_hex(32), secrets.token_hex(32)
    config.write_text(
        json.dumps(
            {
                "project_id": project.id,
                "camera_path_url": cp.url,
                "signing_secret": signing,
                "read_secret": reader,
                "bridge_executable": str(Path(__file__).with_name("submit-card")),
            }
        )
    )
    config.chmod(0o600)
    cmd = [
        str(ROOT / "backend/.venv/bin/python"),
        str(ROOT / "scripts/run_comment_event_relay.py"),
        "--state-dir",
        str(relay_dir),
        "--settings",
        str(config),
    ]
    env = {
        "HOME": str(scratch),
        "PATH": "/usr/bin:/bin",
        "CP321_HERMES_SOCKET": str(hermes_socket),
    }

    def ctl(*args):
        return json.loads(subprocess.check_output([*cmd, *args], env=env, timeout=10))

    with (scratch / "relay.log").open("wb") as log:
        relay = subprocess.Popen([*cmd, "serve"], env=env, stdout=log, stderr=log)
        try:
            assert ctl("status")["session_id"] is None
            cp.stop()
            cp.env["CAMERA_PATH_COMMENT_EVENTS"] = json.dumps(
                {
                    "project_id": project.id,
                    "editor_username": cp.email,
                    "receiver_socket": str(relay_dir / "events.sock"),
                    "signing_secret": signing,
                    "read_secret": reader,
                }
            )
            cp.start()
            assert relay.poll() is None
            yield ctl
        finally:
            relay.terminate()
            relay.wait(timeout=15)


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


async def test_chain(desc, token, cp, project, scratch, hermes_socket):
    async with browser(desc, token) as ws:
        opened = await answer(
            ws, "session.create", request_id="target", source="gui", toolsets=[]
        )
        other = await answer(
            ws, "session.create", request_id="other", source="gui", toolsets=[]
        )
        sid, oid = opened["session_id"], other["session_id"]
        assert "not enabled" in await command(ws, sid, "status")
        assert "enabled for" in await command(ws, sid, "enable " + project.id + " ru")
        with relay_for(cp, project, scratch, hermes_socket) as ctl:
            assert ctl("enable", "--session", sid)["session_id"] == sid
            revision = project.get().headers["etag"]
            payload = note(RU, position=[1, 2, 3])
            created = project.mutate("POST", CREATE, 201, json=payload).json()
            route = pin_thread(created["pin"]["id"])
            project.mutate("POST", route, 201, json=note(EN, annotation=attachment()))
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

            async def delivered():
                page = await answer(ws, "session.transcript", session_id=sid)
                wire = json.dumps(page["rows"], ensure_ascii=False)
                return wire if RU in wire and EN in wire else None

            wire = await until(delivered)
            assert wire.count(RU) == wire.count(EN) == 1
            assert (
                "Комментарий из Camera Path получен." in wire
                and "Received your Camera Path comment." in wire
            )
            assert (
                "Private annotation available in Camera Path." in wire
                and "iVBOR" not in wire
            )
            assert "plugin_card" in wire
            untouched = await answer(ws, "session.transcript", session_id=oid)
            assert RU not in json.dumps(untouched, ensure_ascii=False)
            assert "disabled" in await command(ws, sid, "disable")
            assert ctl("disable")["session_id"] is None
            project.mutate("POST", route, 201, json=note(DISABLED))
            assert "enabled for" in await command(
                ws, sid, "enable " + project.id + " ru"
            )
            assert ctl("enable", "--session", sid)["session_id"] == sid
            project.mutate("POST", route, 201, json=note(RESUMED))

            async def resumed():
                page = await answer(ws, "session.transcript", session_id=sid)
                data = json.dumps(page["rows"], ensure_ascii=False)
                return data if RESUMED in data else None

            assert DISABLED not in await until(resumed)
        return sid


async def verify_reopen(desc, token, sid):
    async with browser(desc, token) as ws:
        reopened = await answer(ws, "session.resume", session_id=sid)
        wire = json.dumps(reopened, ensure_ascii=False)
        assert (
            reopened["session_id"] == sid
            and RU in wire
            and EN in wire
            and RESUMED in wire
        )
        assert DISABLED not in wire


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
            with daemon(root, home, env, barrier=False) as (_, desc):
                sid = asyncio.run(
                    test_chain(
                        desc,
                        (home / TOKEN_PATH).read_text().strip(),
                        cp,
                        project,
                        scratch,
                        sock,
                    )
                )
            with daemon(root, home, env, barrier=False) as (_, desc):
                asyncio.run(
                    verify_reopen(desc, (home / TOKEN_PATH).read_text().strip(), sid)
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
        "PASS: real Camera Path HTTP -> signed Unix delivery -> scoped fetch -> exact Hermes Webapp transcript after gateway restart; no model calls"
    )


if __name__ == "__main__":
    main()
