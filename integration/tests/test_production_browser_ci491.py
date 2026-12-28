"""Opt-in Chromium contract against an already-built production frontend (#491)."""

import json
import os
import shutil
import socket
import subprocess
import time
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlsplit
from uuid import uuid4

import httpx
import pytest
from conftest import ROOT, Backend
from test_library import upload
from test_shared_model_source_browser import triangle

pytestmark = pytest.mark.skipif(
    os.environ.get("CP491_RUN") != "1", reason="opt-in production browser"
)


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
    expected_sha = os.environ.get("CP491_EXPECTED_SHA")
    if expected_sha:
        sha = subprocess.check_output(
            [
                "docker",
                "image",
                "inspect",
                "--format",
                '{{index .Config.Labels "org.opencontainers.image.revision"}}',
                image,
            ],
            text=True,
            timeout=10,
        ).strip()
        assert sha == expected_sha, f"Frontend image revision: expected {expected_sha}, got {sha}"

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
                image,
            ],
            check=True,
            timeout=25,
        )
        yield f"http://127.0.0.1:{port}"
    finally:
        try:
            with (artifacts / "frontend.log").open("w") as log:
                subprocess.run(["docker", "logs", container], stdout=log, stderr=log, timeout=10)
        finally:
            subprocess.run(["docker", "rm", "--force", container], capture_output=True, timeout=30)


def wait_for_project(origin, project_path, project_id):
    deadline = time.monotonic() + 30
    last = "no response"
    with httpx.Client(base_url=origin, timeout=1, trust_env=False) as client:
        while time.monotonic() < deadline:
            try:
                response = client.get(project_path)
                last = f"HTTP {response.status_code}"
                if response.status_code == 200 and response.json().get("id") == project_id:
                    return
            except (httpx.TransportError, ValueError):
                pass
            time.sleep(0.2)
    pytest.fail(f"Production Next proxy did not return the seeded project ({last}): {origin}")


def test_production_live_scene(tmp_path):
    artifacts = Path(os.environ.get("CP491_ARTIFACTS", tmp_path / "artifacts")).resolve()
    artifacts.mkdir(parents=True, exist_ok=True)
    backend = Backend(tmp_path)
    try:
        backend.setup()
        backend.login()
        project = backend.project("Production browser scene")
        red = upload(backend, triangle([1, 0.012, 0.012]), "glb")
        blue = upload(backend, triangle([0.012, 0.012, 1]), "glb")
        first = project.mutate(
            "POST",
            "/scene-objects",
            201,
            json={"library_asset_id": red["id"], "position": [-0.6, 0, 0]},
        ).json()
        etag = project.get().headers["etag"]
        with production_frontend(backend.url, artifacts) as origin:
            wait_for_project(origin, project.path, project.id)
            config = {
                "origin": origin,
                "backend": backend.url,
                "project": project.id,
                "initialEtag": etag,
                "initialPlacement": first["id"],
                "lateAsset": blue["id"],
                "artifacts": str(artifacts),
            }
            log_path = artifacts / "browser.log"
            with log_path.open("w") as log:
                result = subprocess.run(
                    ["node", "scripts/production-browser-ci491.mjs"],
                    cwd=ROOT / "frontend",
                    env={
                        **os.environ,
                        "CP491_FIXTURE": json.dumps(config),
                        "CP491_EDITOR_TOKEN": backend.token,
                    },
                    check=False,
                    timeout=110,
                    stdout=log,
                    stderr=subprocess.STDOUT,
                )
            output = log_path.read_text()
            assert result.returncode == 0, output
            print(output.strip())
        actual = project.get("/scene-objects").json()
        assert {obj["library_asset_id"] for obj in actual} == {red["id"], blue["id"]}
    finally:
        backend.close()
        shutil.copyfile(tmp_path / "backend.log", artifacts / "backend.log")
