"""Text and native annotation After continuity on the compiled #491 image."""

import hashlib
import json
import os
import sqlite3
import subprocess
import time
from contextlib import closing
from urllib.parse import urlsplit
from uuid import UUID, uuid4

import pytest
from annotated_send_readback import (
    annotation_receipt,
    canonical_rows,
    find_receipt,
    png_size,
    sha256,
    stored_annotation,
    stored_comment_counts,
)
from conftest import ROOT
from glb_fixtures import triangle
from httpx import TimeoutException
from production_browser import production_browser_session as production_browser_session
from production_browser import wait_for_project
from test_comment_threads import CREATE, PINS, comment_counts, note, pin_thread
from test_library import upload

pytestmark = pytest.mark.skipif(
    os.environ.get("CP491_RUN") != "1", reason="opt-in production browser"
)
PENDING = "/comment-scene-diffs"
ANNO_TEXT = "Synthetic annotated note on After"
TEXTS = ["Synthetic note on After", "Synthetic first reply", "Synthetic second reply"]


def sqlite_receipt(backend, project_id, key):
    """Independent, read-only join across the persisted receipt, message and pin."""
    database = (backend.directory / "db.sqlite3").as_uri() + "?mode=ro"
    with closing(sqlite3.connect(database, uri=True)) as db:
        db.row_factory = sqlite3.Row
        rows = db.execute(
            """
            SELECT s.project_id, s.client_message_id, s.message_id, s.expected_revision,
                   m.pin_id, m.text, m.author_id, p.proposal_id, p.preview_origin,
                   p.scene_object_id, p.position_x, p.position_y, p.position_z
            FROM comment_submissions AS s
            JOIN comment_messages AS m ON m.id = s.message_id
            JOIN comment_pins AS p ON p.id = m.pin_id AND p.project_id = s.project_id
            WHERE s.project_id = ? AND s.client_message_id = ?
            """,
            (project_id, key),
        ).fetchall()
    (row,) = rows
    return dict(row)


def wait_for_commit(browser, path, log_path, timeout):
    deadline = time.monotonic() + timeout
    while not path.is_file() and browser.poll() is None and time.monotonic() < deadline:
        time.sleep(0.05)
    assert path.is_file(), (
        f"Missing {path.name} (browser exit={browser.poll()})\n{log_path.read_text()}"
    )
    return json.loads(path.read_text())


def seed_after(backend, origin, output, texts, *, annotated=False):
    project = backend.project("Synthetic After comment studio")
    original = project.mutate(
        "POST",
        "/scene-objects",
        201,
        json={
            "primitive": json.dumps({"type": "cube", "color": "#166af2"}),
            "position": [-1.25, 0, 0],
        },
    ).json()
    asset = upload(backend, triangle(1.0, [0.02, 0.94, 0.03, 1]), "glb")
    source = project.mutate(
        "POST",
        CREATE,
        201,
        json=note(
            "Synthetic proposal source", position=[-1.3, 0.3, 0.5], scene_object_id=original["id"]
        ),
    ).json()
    source_id = source["pin"]["id"]
    operation = {
        "op": "create_model",
        "object_id": str(uuid4()),
        "data": {
            "name": "Unapplied triangle",
            "position": [0.7, 0, 0.2],
            "asset": {"asset_id": asset["id"], "file_id": asset["primary_file_id"]},
        },
    }
    draft = project.mutate(
        "POST", PENDING, 201, json={"pin_ids": [source_id], "operations": [operation]}
    ).json()
    assert draft["state"] == "draft" and draft["receipt"] is None
    assert draft["operations"] == [operation]
    scene = project.get("/scene-objects")
    assert scene.json() == [original]
    etag = scene.headers["etag"]
    revision = int(etag.strip('"'))
    seed = project.get(PENDING).json()
    assert seed["scene_revision"] == revision
    assert seed["proposals"] == [{**draft, "pin_id": source_id, "pin_ids": [source_id]}]
    assert project.get(pin_thread(source_id) + "/scene-diff").json() == draft
    wait_for_project(origin, project)
    config = {
        "origin": origin,
        "project": project.id,
        "source": source_id,
        "etag": etag,
        "discovery": seed,
        "binary": urlsplit(asset["files"][0]["download_url"]).path,
        "texts": texts,
        **({"annotated": True} if annotated else {}),
        "output": str(output),
    }
    return project, original, source, draft, scene, revision, seed, config


def launch_after_browser(backend, config, log):
    return subprocess.Popen(
        ["node", "scripts/comment-after-send-next-browser.mjs"],
        cwd=ROOT / "frontend",
        env={
            **os.environ,
            "CP_AFTER_CONFIG": json.dumps(config),
            "CP_AFTER_TOKEN": backend.token,
        },
        stdout=log,
        stderr=subprocess.STDOUT,
    )


def stop_after_browser(browser):
    if browser.poll() is None:
        browser.terminate()
        try:
            browser.wait(timeout=10)
        except subprocess.TimeoutExpired:
            browser.kill()
            browser.wait(timeout=5)


def test_text_sends_keep_after_visible(production_browser_session):
    backend, origin, artifacts = production_browser_session
    assert urlsplit(backend.url).hostname == "127.0.0.1"
    output = artifacts / "comment-after-text-send"
    output.mkdir()
    project, original, source, draft, scene, revision, seed, config = seed_after(
        backend, origin, output, TEXTS
    )
    source_id = source["pin"]["id"]
    proposal = draft["proposal_id"]
    scene_hash = hashlib.sha256(scene.content).hexdigest()
    counts = comment_counts(backend)
    log_path = output / "browser.log"
    with log_path.open("w") as log:
        browser = launch_after_browser(backend, config, log)
        try:
            pin = None
            messages = []
            keys = set()
            for i, text in enumerate(TEXTS):
                sent = wait_for_commit(
                    browser, output / f"commit-{i}.json", log_path, 95 if i == 0 else 35
                )
                prior_tag, tag = f'"{revision + i}"', f'"{revision + i + 1}"'
                assert (sent["status"], sent["cacheControl"], sent["ifMatch"], sent["etag"]) == (
                    201,
                    "no-store",
                    prior_tag,
                    tag,
                )
                key = sent["body"]["client_message_id"]
                assert str(UUID(key)) == key and key not in keys
                keys.add(key)
                accepted = sent["receipt"]
                message = accepted["message"]
                assert message["id"] not in {m["id"] for m in messages}
                assert message["text"] == sent["body"]["text"] == text
                assert (
                    message["author_id"] == source["message"]["author_id"] and message["author_id"]
                )
                assert message["annotation"] is None and message["attachments"] == []
                assert "linked_project" not in message
                if i == 0:
                    pin = accepted["pin"]
                    assert pin["id"] != source_id
                    assert pin["scene_object_id"] == original["id"]
                    assert pin["preview_proposal_id"] == proposal
                    assert pin["position"] == sent["body"]["position"]
                    assert pin["position"][2] == pytest.approx(0.2, abs=1e-4)
                    read = project.get(f"{PINS}/thread-receipts/{key}")
                    assert read.json() == pin and read.headers["etag"] == tag
                    assert read.headers["cache-control"] == "private, no-store"
                assert accepted["pin"] == pin
                messages.append(message)
                assert sent["path"] == project.path + (CREATE if i == 0 else pin_thread(pin["id"]))
                thread = project.get(pin_thread(pin["id"]))
                assert thread.headers["etag"] == tag
                assert thread.json() == {"pin": pin, "messages": messages}
                current_scene = project.get("/scene-objects")
                assert (
                    current_scene.content == scene.content and current_scene.headers["etag"] == tag
                )
                peers = sorted([source_id, pin["id"]])
                pending = project.get(PENDING).json()
                assert pending == {
                    **seed,
                    "scene_revision": revision + i + 1,
                    "proposals": [{**draft, "pin_id": peers[0], "pin_ids": peers}],
                }
                assert project.get(pin_thread(pin["id"]) + "/scene-diff").json() == draft
                saved_counts = comment_counts(backend)
                assert saved_counts == (counts[0] + 1, counts[1] + i + 1, counts[2] + i + 1)
                stored = sqlite_receipt(backend, project.id, key)
                assert stored == {
                    "project_id": project.id,
                    "client_message_id": key,
                    "message_id": message["id"],
                    "expected_revision": revision + i,
                    "pin_id": pin["id"],
                    "text": text,
                    "author_id": message["author_id"],
                    "proposal_id": proposal,
                    "preview_origin": 1,
                    "scene_object_id": original["id"],
                    **dict(
                        zip(
                            ("position_x", "position_y", "position_z"), pin["position"], strict=True
                        )
                    ),
                }
                (output / f"readback-{i}.json").write_text(
                    json.dumps(
                        {
                            "sqlite": stored,
                            "thread": thread.json(),
                            "discovery": pending,
                            "counts": saved_counts,
                            "etag": tag,
                            "scene_sha256": scene_hash,
                        },
                        indent=2,
                    )
                )
                (output / f"release-{i}").touch()
            status = browser.wait(timeout=35)
        finally:
            stop_after_browser(browser)
    assert status == 0, log_path.read_text()
    assert project.get(pin_thread(source_id)).json() == {
        "pin": source["pin"],
        "messages": [source["message"]],
    }
    assert project.get(pin_thread(pin["id"])).json()["messages"] == messages
    assert project.get("/scene-objects").content == scene.content
    assert comment_counts(backend) == (
        counts[0] + 1,
        counts[1] + len(TEXTS),
        counts[2] + len(TEXTS),
    )
    print(log_path.read_text().strip())


def verify_annotated_commit(sent, fixture, rows, counts, *, deadline=None):
    project, original, source, draft, scene, revision, seed, _ = fixture
    backend = project.backend
    prior, tag = scene.headers["etag"], f'"{revision + 1}"'

    def remaining():
        seconds = deadline - time.monotonic()
        if seconds <= 0:
            raise TimeoutError(
                "Independent annotated HTTP/SQLite verification exceeded its deadline"
            )
        return seconds

    def get(path):
        options = {"timeout": remaining()} if deadline is not None else {}
        return backend.request("GET", path, 200, **options)

    # Scope the independent read to the exact submission and seeded revision,
    # not the proxy response's ETag, which may itself be the failure.
    assert (sent["status"], sent["ifMatch"]) == (201, prior)
    assert sent["path"] == project.path + CREATE
    body = sent["body"]
    key = body["client_message_id"]
    pin, message = (sent["receipt"][name] for name in ("pin", "message"))
    source_id = source["pin"]["id"]
    proposal = draft["proposal_id"]
    assert pin["id"] != source_id and pin["preview_proposal_id"] == proposal
    assert pin["scene_object_id"] == original["id"] != draft["operations"][0]["object_id"]
    assert pin["position"] == body["position"]
    assert pin["position"][2] == pytest.approx(0.2, abs=1e-4)
    assert message["text"] == pin["text"] == body["text"] == ANNO_TEXT
    assert message["author_id"] and message["author_id"] == source["message"]["author_id"]
    assert body["preview_hit"] == {"proposal_id": proposal, "revision": draft["revision"]}
    thread_path = pin_thread(pin["id"])
    href = f"{project.path}{thread_path}/messages/{message['id']}/annotation"
    png, asset, replay = annotation_receipt(sent, href)
    receipt = get(f"{project.path}{PINS}/thread-receipts/{key}")
    assert receipt.headers["cache-control"] == "private, no-store"
    assert receipt.json() == pin and receipt.headers["etag"] == tag
    thread = get(project.path + thread_path)
    assert thread.headers["etag"] == tag and thread.json() == {"pin": pin, "messages": [message]}
    source_path = pin_thread(source_id)
    assert get(project.path + source_path).json() == {
        "pin": source["pin"],
        "messages": [source["message"]],
    }
    assert get(project.path + thread_path + "/scene-diff").json() == draft
    assert get(project.path + source_path + "/scene-diff").json() == draft
    peers = sorted([source_id, pin["id"]])
    discovery = get(project.path + PENDING).json()
    assert discovery == {
        **seed,
        "scene_revision": revision + 1,
        "proposals": [{**draft, "pin_id": peers[0], "pin_ids": peers}],
    }
    current_scene = get(project.path + "/scene-objects")
    assert current_scene.content == scene.content and current_scene.headers["etag"] == tag
    assert canonical_rows(backend.directory, project.id) == rows
    assert stored_comment_counts(backend.directory, project.id) == tuple(n + 1 for n in counts)
    stored, thumbnail = stored_annotation(
        backend.directory,
        project.id,
        key,
        raw=png,
        replay=replay,
        primary_fields={
            "asset_id": asset,
            "message_id": message["id"],
            "pin_id": pin["id"],
            "text": ANNO_TEXT,
            "author_id": message["author_id"],
            "proposal_id": proposal,
            "expected_revision": revision,
            "preview_origin": 1,
            "scene_object_id": original["id"],
            **dict(zip(("position_x", "position_y", "position_z"), pin["position"], strict=True)),
        },
    )
    for url, expected in ((href, png), (f"{href}?thumbnail=true", thumbnail)):
        image = get(url)
        assert image.headers["content-type"].split(";")[0] == "image/png"
        assert image.content == expected
    if deadline is not None:
        remaining()
    return {
        "sqlite": stored,
        "thread": thread.json(),
        "discovery": discovery,
        "scene_sha256": sha256(current_scene.content),
        "etag": tag,
        "image": {
            "pin": pin["id"],
            "message": message["id"],
            "originalSize": list(png_size(png)),
            "sha256": sha256(png),
            "thumbnail": list(png_size(thumbnail)),
            "thumbnailSha256": sha256(thumbnail),
        },
    }


def read_json(path):
    return json.loads(path.read_text())


def publish_annotated_readback(path, data):
    """Publish a complete file exactly once; the route polls concurrently."""
    temporary = path.with_suffix(".tmp")
    with temporary.open("x") as output:
        json.dump(data, output, indent=2)
    try:
        os.link(temporary, path)
    finally:
        temporary.unlink()


def approve_annotated_commit(browser, output, log_path, fixture, rows, counts):
    sent = wait_for_commit(browser, output / "commit-0.json", log_path, 95)
    deadline = time.monotonic() + 12
    submitted = {"path": sent["path"], "key": sent["body"]["client_message_id"]}
    identity = {"index": 0, **submitted, "ifMatch": sent["ifMatch"]}
    acknowledgement = {
        **identity,
        "verification": "verified",
        "release": "refused",
        "failure": None,
    }
    checked = None
    try:
        assert (
            read_json(output / "intent.json") == read_json(output / "forwarding.json") == submitted
        )
        assert json.loads(sent["receiptBody"]) == sent["receipt"]
        # Verify the exact commit independently of browser delivery and raw
        # proxy headers, and retain the successful read even if release is refused.
        checked = verify_annotated_commit(sent, fixture, rows, counts, deadline=deadline)
        publish_annotated_readback(output / "readback-0.json", checked)
    except Exception as error:
        acknowledgement["verification"] = (
            "timeout" if isinstance(error, (TimeoutError, TimeoutException)) else "error"
        )
        acknowledgement["failure"] = f"{type(error).__name__}: {error}"
    else:
        try:
            assert sent["etag"] == checked["etag"], "Annotated proxy 201 ETag"
            assert sent["cacheControl"] == "no-store", "Annotated proxy 201 Cache-Control"
            held = output / "receipt-held.json"
            hold_error = output / "receipt-hold-error.json"
            while time.monotonic() < deadline and browser.poll() is None:
                if hold_error.is_file():
                    fault = read_json(hold_error)
                    assert all(fault.get(key) == value for key, value in identity.items())
                    raise AssertionError(fault["failure"])
                if held.is_file():
                    read_json(held)
                    assert not (output / "browser-201.json").exists()
                    acknowledgement["release"] = "approved"
                    break
                time.sleep(0.05)
            else:
                raise TimeoutError(
                    "No terminal browser hold witness for independent annotated readback"
                )
        except Exception as error:
            acknowledgement["failure"] = f"{type(error).__name__}: {error}"
    # Refusals and verification errors acknowledge terminal readback as well.
    # Node retains the first header/witness fault and owns abort and teardown.
    publish_annotated_readback(output / "reader-0.json", acknowledgement)
    return sent, checked


def reconcile_annotated_failure(output, fixture, counts):
    """Never replay a write, even if the proxy status or browser receipt is absent."""
    project, _, _, _, scene, _, _, _ = fixture
    backend = project.backend
    stages = (
        "intent",
        "forwarding",
        "proxy-post",
        "commit-0",
        "readback-0",
        "reader-0",
        "reader-wait-0",
        "receipt-held",
        "receipt-hold-error",
        "browser-201",
        "discovery-held",
        "ordinary-after",
        "outgoing-document",
        "glb-boundary",
        "reload-counters",
        "reload",
    )
    diagnostics = {"present": [name for name in stages if (output / f"{name}.json").is_file()]}
    for stage in ("intent", "forwarding", "proxy-post", "browser-201"):
        if stage in diagnostics["present"]:
            diagnostics[stage] = read_json(output / f"{stage}.json")
    # Persist the stage ledger before attempting any fallible HTTP diagnostics.
    log = output / "failure-readback.json"
    log.write_text(json.dumps(diagnostics, indent=2))
    key = diagnostics.get("intent", {}).get("key")
    if key and str(UUID(key)) == key:
        stored = find_receipt(backend.directory, project.id, key)
        diagnostics["sqlite"] = stored
        # Use an independently owned HTTP client and exact scoped receipt key.
        receipt = backend.client.get(
            f"{project.path}{PINS}/thread-receipts/{key}",
            headers={"Authorization": f"Bearer {backend.token}"},
            timeout=3,
        )
        diagnostics["http_receipt"] = {
            "status": receipt.status_code,
            "etag": receipt.headers.get("etag"),
        }
        if receipt.status_code == 200 and stored:
            pin = receipt.json()
            thread = project.get(pin_thread(stored["pin_id"]))
            diagnostics["confirmed_exact_read"] = pin["id"] == stored["pin_id"] and any(
                row["id"] == stored["message_id"] for row in thread.json()["messages"]
            )
        log.write_text(json.dumps(diagnostics, indent=2))
    current = project.get("/scene-objects")
    diagnostics["canonical_bytes_unchanged"] = current.content == scene.content
    diagnostics["scene_etag"] = current.headers["etag"]
    diagnostics["counts_before"] = counts
    diagnostics["counts_after"] = stored_comment_counts(backend.directory, project.id)
    log.write_text(json.dumps(diagnostics, indent=2))


def test_annotated_send_keeps_after_visible_and_reopens_saved_png(production_browser_session):
    backend, origin, artifacts = production_browser_session
    assert urlsplit(backend.url).hostname == "127.0.0.1"
    output = artifacts / "comment-after-annotated-send"
    output.mkdir()
    fixture = seed_after(backend, origin, output, [ANNO_TEXT], annotated=True)
    counts = stored_comment_counts(backend.directory, fixture[0].id)
    rows = canonical_rows(backend.directory, fixture[0].id)
    (original,) = rows
    assert original["id"] == fixture[1]["id"]
    try:
        log_path = output / "browser.log"
        with log_path.open("w") as log:
            browser = launch_after_browser(backend, fixture[-1], log)
            try:
                try:
                    sent, checked = approve_annotated_commit(
                        browser, output, log_path, fixture, rows, counts
                    )
                except Exception as error:
                    if (output / "commit-0.json").is_file():
                        # If publishing the acknowledgement itself fails,
                        # let the driver enforce its own deadline and first fault.
                        try:
                            status = browser.wait(timeout=25)
                        except subprocess.TimeoutExpired as teardown_error:
                            error.add_note(str(teardown_error))
                        else:
                            if status != 0:
                                raise AssertionError(log_path.read_text()) from error
                    raise
                status = browser.wait(timeout=95)
            finally:
                stop_after_browser(browser)
        assert status == 0, log_path.read_text()
        assert checked is not None
        assert (output / "receipt-held.json").is_file()
        assert (output / "browser-201.json").is_file()
        assert (output / "discovery-held.json").is_file()
        assert (output / "ordinary-after.json").is_file()
        assert (output / "outgoing-document.json").is_file()
        assert (output / "glb-boundary.json").is_file()
        assert (output / "reload-counters.json").is_file()
        assert read_json(output / "reload.json") == checked["image"]
        assert verify_annotated_commit(sent, fixture, rows, counts) == checked
    except Exception as error:
        try:
            reconcile_annotated_failure(output, fixture, counts)
        except Exception as readback_error:
            error.add_note(f"Independent failure readback also failed: {readback_error}")
        raise
    print(log_path.read_text().strip())
