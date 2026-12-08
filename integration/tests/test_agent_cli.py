import json
import os
import socket
import stat
import subprocess
import sys
import time
from contextlib import contextmanager

import pytest
from conftest import ROOT
from test_api_keys import KEYS, issue
from test_chat_assets import PNG
from test_library import PLY
from test_pass_jobs import JOBS, definition, pass_


@contextmanager
def issuer(backend, path, uid):
    command = [
        str(ROOT / "backend/.venv/bin/camera-path-agent-issuer"),
        "--socket",
        str(path),
        "--agent-uid",
        str(uid),
    ]
    with subprocess.Popen(
        command, cwd=backend.directory, env=backend.env, stdout=backend.log, stderr=backend.log
    ) as process:
        try:
            deadline = time.monotonic() + 10
            while True:
                assert process.poll() is None, "The local issuer exited before becoming ready"
                try:
                    with socket.socket(socket.AF_UNIX) as connection:
                        connection.connect(str(path))
                    break
                except (FileNotFoundError, ConnectionRefusedError):
                    assert time.monotonic() < deadline, "The issuer socket did not become ready"
                    time.sleep(0.05)
            yield
        finally:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=5)
                raise
    assert process.returncode == 0 and not path.exists()


def bootstrap(backend, path, key_file, *args):
    return subprocess.run(
        [
            str(ROOT / "backend/.venv/bin/camera-path-agent-bootstrap"),
            "--socket",
            str(path),
            "--key-file",
            str(key_file),
            *args,
        ],
        cwd=backend.directory,
        env=backend.env,
        capture_output=True,
        text=True,
        timeout=15,
    )


def cli(backend, config, *args, binary=False):
    # Production uses /etc/camera-path/agent.toml. Use a disposable config here.
    return subprocess.run(
        [
            str(ROOT / "cli/.venv/bin/python"),
            "-c",
            "from pathlib import Path; import sys; "
            "from camera_path_cli.agent import run; run(Path(sys.argv.pop(1)))",
            str(config),
            *args,
        ],
        cwd=backend.directory,
        env=backend.env,
        capture_output=True,
        text=not binary,
        timeout=15,
    )


@pytest.fixture
def agent_files(backend):
    key_file = backend.directory / "agent" / "agent.key"
    config = backend.directory / "agent.toml"
    config.write_text(f'api_url = "{backend.url}"\nkey_file = "{key_file}"\n')
    job = backend.directory / "job.json"
    plan = definition(pass_("image", "generate_image", prompt="A chair"))
    job.write_text(json.dumps({"name": "Local agent job", "definition": plan}))
    return config, key_file, job


def submit_and_check(backend, config, job, token):
    created = cli(backend, config, "create", str(job))
    assert created.returncode == 0 and token not in created.stdout
    job_id = json.loads(created.stdout)["id"]
    started = cli(backend, config, "start", job_id)
    assert started.returncode == 0 and json.loads(started.stdout)["status"] == "queued"
    status = cli(backend, config, "status", job_id)
    assert status.returncode == 0 and json.loads(status.stdout)["id"] == job_id


def test_agent_cli_uses_a_preissued_key(editor, agent_files):
    b = editor
    config, key_file, job = agent_files
    assert cli(b, config, "create", str(job)).returncode != 0
    _, headers = issue(b, "agent")
    token = headers["Authorization"].removeprefix("Bearer ")
    key_file.parent.mkdir(mode=0o700)
    key_file.write_text(token)
    key_file.chmod(0o600)
    submit_and_check(b, config, job, token)


def test_agent_cli_edits_scene_and_transfers_assets(editor, agent_files):
    b = editor
    config, key_file, _ = agent_files
    _, agent = issue(b, "agent", allow_destructive=True)
    _, worker = issue(b, "worker")
    key_file.parent.mkdir(mode=0o700)
    key_file.write_text(agent["Authorization"].removeprefix("Bearer "))
    key_file.chmod(0o600)
    body = b.directory / "request.json"

    def run(*args, data=None):
        if data is not None:
            body.write_text(json.dumps(data))
            args = (*args, "--json", str(body))
        result = cli(b, config, *args)
        assert result.returncode == 0, result.stderr
        return json.loads(result.stdout)

    b.request("POST", "/api/v1/projects", 401, headers=worker, json={"name": "Unauthorized"})
    project = run("createProject", "--with-etag", data={"name": "Agent scene"})
    project_arg = ("--project-id", project["data"]["id"])
    initial_etag = project["etag"]
    assert run("listSceneObjects", *project_arg, "--with-etag") == {
        "etag": initial_etag,
        "data": [],
    }

    model = b.directory / "chair.ply"
    model.write_bytes(PLY)
    asset = run("uploadLibraryAsset", "--file", str(model))
    download = cli(b, config, "downloadLibraryAsset", "--asset-id", asset["id"], binary=True)
    assert download.returncode == 0 and download.stdout == PLY
    placed = run(
        "createSceneObject",
        *project_arg,
        "--if-match",
        initial_etag,
        "--with-etag",
        data={"library_asset_id": asset["id"], "position": [1, 2, 3]},
    )
    object_arg = ("--object-id", placed["data"]["id"])
    body.write_text('{"visible":false}')
    stale = cli(
        b,
        config,
        "updateSceneObject",
        *project_arg,
        *object_arg,
        "--if-match",
        initial_etag,
        "--json",
        str(body),
    )
    assert stale.returncode != 0 and "HTTP 409" in stale.stderr
    updated = run(
        "updateSceneObject",
        *project_arg,
        *object_arg,
        "--if-match",
        placed["etag"],
        "--with-etag",
        data={"visible": False},
    )
    assert not updated["data"]["visible"]
    assert run("listSceneObjects", *project_arg) == [updated["data"]]
    assert (
        run("deleteSceneObject", *project_arg, *object_arg, "--if-match", updated["etag"]) is None
    )

    image = b.directory / "chat.png"
    image.write_bytes(PNG)
    attachment = run("uploadChatAttachment", *project_arg, "--file", str(image))
    content = cli(
        b,
        config,
        "getChatAttachmentContent",
        *project_arg,
        "--attachment-id",
        attachment["id"],
        binary=True,
    )
    assert content.returncode == 0 and content.stdout == PNG
    assert cli(b, config, "createApiKey").returncode != 0


@pytest.mark.skipif(sys.platform != "linux", reason="Linux peer credentials")
def test_local_bootstrap_and_agent_job_cli(backend, agent_files):
    try:
        with socket.socket(socket.AF_UNIX):
            pass
    except PermissionError:
        if os.environ.get("CP_REQUIRE_AGENT_UNIX_SOCKET"):
            raise
        pytest.skip("The test sandbox forbids creating Unix sockets")
    b = backend
    config, key_file, job = agent_files
    uid = os.geteuid()
    path = b.directory / "agent-keys.sock"
    assert cli(b, config, "create", str(job)).returncode != 0
    b.request("POST", KEYS, 401, auth=False, json={"role": "agent", "name": "Anonymous"})
    with issuer(b, path, uid + 1):
        refused = bootstrap(b, path, key_file)
        assert refused.returncode != 0 and "not authorized" in refused.stderr
        assert not key_file.exists()

    with issuer(b, path, uid):
        initial = bootstrap(b, path, key_file)
        assert initial.returncode == 0 and not initial.stdout and not initial.stderr
        first_key = key_file.read_text().strip()
        assert stat.S_IMODE(key_file.stat().st_mode) == 0o600
        assert bootstrap(b, path, key_file).returncode == 0
        assert key_file.read_text().strip() == first_key

        submit_and_check(b, config, job, first_key)

        rotated = bootstrap(b, path, key_file, "--rotate")
        assert rotated.returncode == 0 and not rotated.stdout and not rotated.stderr
        second_key = key_file.read_text().strip()
        assert first_key != second_key
        b.request(
            "POST",
            JOBS,
            401,
            auth=False,
            headers={"Authorization": f"Bearer {first_key}"},
            json={"definition": definition()},
        )
        b.login()
        keys = b.request("GET", KEYS).json()
        assert len(keys) == 1 and keys[0]["role"] == "agent"

    b.request("DELETE", f"{KEYS}/{keys[0]['id']}", 204)
    assert b.request("GET", KEYS).json() == []
    assert cli(b, config, "create", str(job)).returncode != 0
    assert bootstrap(b, path, key_file, "--rotate").returncode != 0
    logs = (b.directory / "backend.log").read_text()
    assert first_key not in logs and second_key not in logs
