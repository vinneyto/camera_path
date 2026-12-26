import ctypes
import json
import os
import platform
import shutil
import socket
import subprocess
import sys
import time
from pathlib import Path

import httpx
import pytest
from jsonschema import Draft202012Validator

from camera_path.config import Settings
from camera_path.hermes_comment_worker_setup import HermesCommentWorkerSetup

INTEGRATION = Path(__file__).resolve().parents[2] / "integrations/hermes-comment-agent"


def test_packaged_manifest_is_strict_json_with_only_bound_tools():
    profile = json.loads((INTEGRATION / "profile.json").read_text())
    query, proposal = profile["tools"]
    assert query["name"] == "query_scene_objects"
    assert proposal["name"] == "create_proposal"
    assert all(tool["strict"] is False for tool in (query, proposal))
    selector = query["parameters"]
    assert selector["additionalProperties"] is False
    assert selector["required"] == []
    assert set(selector["properties"]) == {"parent_id", "name", "ids", "fields", "limit", "cursor"}
    schema = Draft202012Validator(selector)
    assert schema.is_valid({}) and schema.is_valid({"parent_id": None})
    assert schema.is_valid({"parent_id": "saved-model", "fields": ["visible"], "limit": 2})
    assert not schema.is_valid({"parent_id": 0})
    assert not schema.is_valid({"project_id": "outside-scope"})
    assert all(
        not schema.is_valid({key: None}) for key in selector["properties"] if key != "parent_id"
    )
    assert {"position", "visible"} <= set(selector["properties"]["fields"]["items"]["enum"])
    assert proposal["parameters"]["required"] == ["operations", "summary"]
    assert set(proposal["parameters"]["properties"]) == {"operations", "summary"}


PROVIDER_ENV = {
    "CAMERA_PATH_HERMES_COMMENT_PROVIDER": "custom",
    "CAMERA_PATH_HERMES_COMMENT_API_MODE": "chat_completions",
    "CAMERA_PATH_HERMES_COMMENT_BASE_URL": "http://127.0.0.1:8081/v1",
    "CAMERA_PATH_HERMES_COMMENT_MODEL": "explicit-fixture-model",
    "CAMERA_PATH_HERMES_COMMENT_API_KEY": "disposable-provider-key",
}


def check_provider(tmp_path, env):
    return subprocess.run(
        [sys.executable, "-IB", str(INTEGRATION / "launch.py"), "--check-provider"],
        cwd=tmp_path,
        env=env,
        timeout=5,
        capture_output=True,
    )


def test_transport_switch_changes_only_trusted_worker_mode(tmp_path, monkeypatch):
    settings = Settings(_env_file=None, hermes_comment_runtime_dir=tmp_path)
    for key, value in PROVIDER_ENV.items():
        monkeypatch.setenv(key, value)
    monkeypatch.setenv("OPENAI_API_KEY", "ambient-unapproved-key")
    chat_argv, chat_env = HermesCommentWorkerSetup(settings).prepare(tmp_path / "job", 4, 5, 6)
    monkeypatch.setenv("CAMERA_PATH_HERMES_COMMENT_API_MODE", "codex_responses")
    responses_argv, responses_env = HermesCommentWorkerSetup(settings).prepare(
        tmp_path / "job", 4, 5, 6
    )
    assert chat_argv == responses_argv
    assert responses_env == {**chat_env, "CAMERA_PATH_HERMES_COMMENT_API_MODE": "codex_responses"}
    assert chat_env["CAMERA_PATH_HERMES_COMMENT_API_MODE"] == "chat_completions"
    assert chat_env["CAMERA_PATH_HERMES_COMMENT_PROVIDER"] == "custom"
    assert "OPENAI_API_KEY" not in responses_env


@pytest.mark.parametrize(
    ("provider", "mode", "base_url"),
    [
        ("custom", "chat_completions", "https://service.invalid/v1"),
        ("custom", "codex_responses", "https://bücher.example.invalid/v1/"),
        ("custom", "codex_responses", "http://127.0.0.1:8081/v1"),
        ("custom", "chat_completions", "http://[::1]:8081/v1"),
        (None, None, "https://api.openai.com/v1"),
        ("openai-api", "codex_responses", "https://eu.api.openai.com/v1/"),
    ],
)
def test_launcher_preflights_valid_provider_urls(tmp_path, provider, mode, base_url):
    env = {**PROVIDER_ENV, "CAMERA_PATH_HERMES_COMMENT_BASE_URL": base_url}
    for key, value in (("PROVIDER", provider), ("API_MODE", mode)):
        name = f"CAMERA_PATH_HERMES_COMMENT_{key}"
        if value is None:
            env.pop(name)
        else:
            env[name] = value
    process = check_provider(tmp_path, env)
    assert (process.returncode, process.stdout, process.stderr) == (0, b"", b"")


@pytest.mark.parametrize(
    ("name", "value"),
    [
        ("BASE_URL", "http://service.invalid/v1"),
        ("BASE_URL", "http://127.0.0.1:0/v1"),
        ("BASE_URL", "http://127.0.0.1:654321/v1"),
        ("BASE_URL", "https://user:***@service.invalid/v1"),
        ("BASE_URL", "https://service.invalid/v1?secret=private-url-secret"),
        ("BASE_URL", "http://127.0.0.1\t:8081/v1"),
        ("BASE_URL", "https://🦉.example.invalid/v1"),
        ("BASE_URL", "https://invalid%00host.example/v1"),
        ("PROVIDER", "openai-api"),  # Loopback is not direct OpenAI.
        ("PROVIDER", "openai-codex"),
        ("PROVIDER", "auto"),
        ("API_MODE", "codex_app_server"),
        ("API_MODE", ""),
        ("MODEL", ""),
        ("API_KEY", None),
        ("API_KEY", "  disposable-provider-key\r\n"),
    ],
)
def test_launcher_preflights_invalid_provider_configuration(tmp_path, name, value):
    env = {**PROVIDER_ENV, "OPENAI_API_KEY": "ambient-not-a-provider-key"}
    name = f"CAMERA_PATH_HERMES_COMMENT_{name}"
    if value is None:
        env.pop(name)
    else:
        env[name] = value
    process = check_provider(tmp_path, env)
    assert (process.returncode, process.stdout, process.stderr) == (
        1,
        b"",
        b"Invalid comment agent provider, API mode, model, base URL or API key\n",
    )


def test_worker_uses_the_validated_route_as_its_only_landlock_tcp_port(tmp_path):
    if sys.platform != "linux" or platform.machine() not in {"x86_64", "aarch64"}:
        pytest.skip("Linux comment worker containment")
    if ctypes.CDLL(None).syscall(444, None, 0, 1) < 4:
        pytest.skip("Landlock ABI 4 is required")
    # Run the real worker bootstrap up to the model entry point. The network
    # check uses two listening localhost ports, so refusal is not a closed port.
    runtime = tmp_path / "runtime"
    runtime.mkdir()
    folder = tmp_path / "job"
    folder.mkdir()
    script = """
import os, runpy, socket, sys, time
from pathlib import Path
integration, runtime, fd, allowed, denied = sys.argv[1:]
worker = runpy.run_path(str(Path(integration) / 'launch.py'))['worker']

def probe(runtime, ipc, deadline, profile, route):
    assert route.api_mode == "chat_completions"
    assert route.provider == "custom"
    assert route.tcp_port == int(allowed)
    assert route.api_key == 'disposable-provider-key'
    assert not any(name.startswith('CAMERA_PATH_HERMES_COMMENT_') for name in os.environ)
    home_config = (Path(os.environ['HERMES_HOME']) / 'config.yaml').read_text()
    assert route.api_key not in home_config
    with socket.create_connection(('127.0.0.1', int(allowed)), timeout=1):
        pass
    try:
        socket.create_connection(('127.0.0.1', int(denied)), timeout=1).close()
    except PermissionError:
        pass
    else:
        raise AssertionError('Landlock did not refuse a distinct listening port')

worker.__globals__['run'] = probe
worker(Path(runtime), int(fd), time.monotonic_ns() + 10_000_000_000, Path(integration))
"""
    peer, child = socket.socketpair()
    with (
        peer,
        child,
        socket.create_server(("127.0.0.1", 0)) as allowed,
        socket.create_server(("127.0.0.1", 0)) as denied,
    ):
        port = allowed.getsockname()[1]
        denied_port = denied.getsockname()[1]
        process = subprocess.run(
            [
                sys.executable,
                "-IB",
                "-c",
                script,
                str(INTEGRATION),
                str(runtime),
                str(child.fileno()),
                str(port),
                str(denied_port),
            ],
            cwd=folder,
            env={
                **PROVIDER_ENV,
                "CAMERA_PATH_HERMES_COMMENT_BASE_URL": f"http://127.0.0.1:{port}/v1",
                "CP_COMMENT_PROVIDER_PORT": str(denied_port),  # A separate port cannot override it.
                "HERMES_HOME": str(folder / "home"),
                "HERMES_INSTALL_STATE_DIR": str(folder / "install"),
            },
            pass_fds=(child.fileno(),),
            timeout=10,
            capture_output=True,
        )
    assert process.returncode == 0, process.stderr.decode()


@pytest.mark.skipif(sys.platform != "linux", reason="Linux worker guardian")
@pytest.mark.parametrize("owner_alive", [True, False], ids=["live-owner", "dead-owner"])
def test_launcher_bootstraps_worker_only_if_owner_is_alive(tmp_path, owner_alive):
    python = sys.executable
    if not hasattr(os, "pidfd_open"):
        # Some backend Python builds omit pidfd_open. Try the system
        # interpreter with the backend venv's pure-Python URL dependency.
        python = shutil.which("python3", path=os.defpath)
        if (
            not python
            or subprocess.run(
                [python, "-IB", "-c", "from os import pidfd_open"],
                env={},
                timeout=3,
                capture_output=True,
            ).returncode
        ):
            pytest.skip("Linux guardian requires a Python build with os.pidfd_open")
    runtime = tmp_path / "runtime"
    runtime.mkdir()
    home = tmp_path / "home"
    # Run the real launcher and guardian. Witness bootstrap after provider
    # validation and state setup, then stop before Landlock or any Hermes import.
    script = """
import os, runpy, sys
from types import SimpleNamespace

launcher = sys.argv.pop(1)
sys.path.append(sys.argv.pop(1))

def witness(*args):
    os.write(1, b'worker bootstrapped\\n')
    os._exit(0)

sys.modules['containment'] = SimpleNamespace(contain=witness)
raise SystemExit(runpy.run_path(launcher)['main']())
"""
    read_fd, write_fd = os.pipe()
    peer, child = socket.socketpair()
    with os.fdopen(read_fd, "rb") as lifetime, os.fdopen(write_fd, "wb") as owner, peer, child:
        if not owner_alive:
            owner.close()  # EOF is already present before starting the guardian.
        process = subprocess.run(
            [
                python,
                "-IB",
                "-c",
                script,
                str(INTEGRATION / "launch.py"),
                str(Path(httpx.__file__).resolve().parents[1]),
                str(runtime),
                str(child.fileno()),
                str(lifetime.fileno()),
                str(time.monotonic_ns() + 10_000_000_000),
            ],
            cwd=tmp_path,
            env={
                **PROVIDER_ENV,
                "HERMES_HOME": str(home),
                "HERMES_INSTALL_STATE_DIR": str(tmp_path / "install"),
            },
            pass_fds=(lifetime.fileno(), child.fileno()),
            start_new_session=True,
            timeout=3,
            capture_output=True,
        )
    assert process.stderr == b""
    if owner_alive:
        assert process.stdout == b"worker bootstrapped\n"
        assert (home / "config.yaml").is_file()
        assert process.returncode == 0
    else:
        assert process.stdout == b"", "Worker bootstrapped after owner death"
        assert not home.exists(), "Worker started state setup after owner death"
        assert process.returncode == 1
