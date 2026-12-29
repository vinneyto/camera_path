"""One instance of the production frontend image and disposable API per browser suite."""

import os
import shutil
import socket
import subprocess
import time
from contextlib import contextmanager
from pathlib import Path
from tempfile import mkdtemp
from urllib.parse import urlsplit
from uuid import uuid4

import httpx
import pytest
from conftest import Backend


def loopback_origin(value):
    url = urlsplit(value)
    assert value == f"http://127.0.0.1:{url.port}" and url.port, "Expected a loopback HTTP origin"
    return value


@contextmanager
def production_frontend(backend_url, artifacts):
    external = os.environ.get("CP491_FRONTEND_URL")
    if external:
        origin = loopback_origin(external)
        print(f"Point the existing frontend at CAMERA_PATH_BACKEND_URL={backend_url}", flush=True)
        yield origin
        return

    image = os.environ["CP491_FRONTEND_IMAGE"]
    expected_sha = os.environ["CP491_EXPECTED_SHA"]
    image_id, sha = subprocess.check_output(
        [
            "docker",
            "image",
            "inspect",
            "--format",
            '{{.Id}} {{index .Config.Labels "org.opencontainers.image.revision"}}',
            image,
        ],
        text=True,
        timeout=10,
    ).split()
    assert sha == expected_sha, f"Frontend image revision: expected {expected_sha}, got {sha}"
    print(f"Production browser frontend: {image_id} (revision {sha})", flush=True)

    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    container = f"camera-path-production-browser-{uuid4().hex}"
    try:
        subprocess.run(
            [
                "docker",
                "run",
                "--detach",
                "--pull=never",
                "--name",
                container,
                # Backend's test socket and Next's listener are both runner-loopback only.
                "--network=host",
                "-e",
                "HOSTNAME=127.0.0.1",
                "-e",
                f"PORT={port}",
                "-e",
                f"CAMERA_PATH_BACKEND_URL={backend_url}",
                image_id,
            ],
            check=True,
            timeout=25,
        )
        yield f"http://127.0.0.1:{port}"
    finally:
        with (artifacts / "frontend.log").open("w") as log:
            try:
                subprocess.run(["docker", "logs", container], stdout=log, stderr=log, timeout=10)
            finally:
                cleanup = subprocess.run(
                    ["docker", "rm", "--force", container],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    text=True,
                    timeout=30,
                )
                if cleanup.returncode and "No such container" not in cleanup.stdout:
                    pytest.fail(f"Could not remove the test frontend: {cleanup.stdout.strip()}")


def wait_for_project(origin, project):
    deadline = time.monotonic() + 30
    last = "no response"
    with httpx.Client(base_url=origin, timeout=1, trust_env=False) as client:
        while time.monotonic() < deadline:
            try:
                response = client.get(project.path)
                last = f"HTTP {response.status_code}"
                if response.status_code == 200 and response.json().get("id") == project.id:
                    return
            except (httpx.TransportError, ValueError):
                pass
            time.sleep(0.2)
    pytest.fail(f"Production Next proxy did not return the seeded project ({last}): {origin}")


@pytest.fixture(scope="session")
def production_browser_session(tmp_path_factory):
    directory = tmp_path_factory.mktemp("production-browser")
    artifacts = Path(os.environ.get("CP491_ARTIFACTS", directory / "artifacts")).resolve()
    # Modules register the session fixture separately. Keep service logs
    # under the upload root without one instance replacing another's logs.
    service_root = artifacts / "services"
    service_root.mkdir(parents=True, exist_ok=True)
    service_logs = Path(mkdtemp(prefix=f"{directory.name}-", dir=service_root))
    print(f"Production browser service logs: {service_logs}", flush=True)
    backend = Backend(directory)
    try:
        backend.setup()
        backend.login()
        with production_frontend(backend.url, service_logs) as origin:
            yield backend, origin, artifacts
    finally:
        try:
            backend.close()
        finally:
            shutil.copyfile(directory / "backend.log", service_logs / "backend.log")
