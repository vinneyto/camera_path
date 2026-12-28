"""Opt-in Chromium contract against an already-built production frontend (#491)."""

import json
import os
import subprocess

import pytest
from conftest import ROOT
from production_browser import production_browser_session as production_browser_session
from production_browser import wait_for_project
from test_library import upload
from test_shared_model_source_browser import triangle

pytestmark = pytest.mark.skipif(
    os.environ.get("CP491_RUN") != "1", reason="opt-in production browser"
)


def test_production_live_scene(production_browser_session):
    backend, origin, artifacts = production_browser_session
    artifacts = artifacts / "live-scene"
    artifacts.mkdir(parents=True, exist_ok=True)
    project = backend.project("Production browser scene")
    red = upload(backend, triangle([1, 0.012, 0.012]), "glb")
    blue = upload(backend, triangle([0.012, 0.012, 1]), "glb")
    first = project.mutate(
        "POST",
        "/scene-objects",
        201,
        json={"library_asset_id": red["id"], "position": [-0.6, 0, 0]},
    ).json()
    wait_for_project(origin, project)
    config = {
        "origin": origin,
        "backend": backend.url,
        "project": project.id,
        "initialEtag": project.get().headers["etag"],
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
