"""Scoped HTTP contract tests; the fake transport never opens a network connection."""

import importlib.util
import json
import os
from contextlib import contextmanager, nullcontext
from copy import deepcopy
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from threading import Thread
from uuid import uuid4

import httpx
import pytest

PLUGIN = Path(__file__).resolve().parents[1] / "hermes_comment_bridge/plugin/camera-path-bridge"
PROJECT, PIN, CHAIR, TABLE, CLIENT, OTHER = (str(uuid4()) for _ in range(6))
TOKEN = "cpkey_" + "a" * 43
SECRET_URL = "https://library.invalid/model?signature=do-not-expose"
PROJECT_ROUTE = f"/api/v1/projects/{PROJECT}"
THREAD_ROUTE = f"{PROJECT_ROUTE}/comment-pins/{PIN}/thread"
OBJECTS_ROUTE = f"{PROJECT_ROUTE}/scene-objects"
MOVE_ROUTE = f"{OBJECTS_ROUTE}/{CHAIR}"


def allow_write(_sending):
    return nullcontext(True)


@pytest.fixture
def scene():
    spec = importlib.util.spec_from_file_location("scene_api_under_test", PLUGIN / "scene_api.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class Backend:
    def __init__(self):
        self.revision = 8
        self.calls = []
        self.mutations = []
        self.patch = "ok"
        self.other_editor_position = None
        self.post = "ok"
        self.override = None
        self.objects = [self.object(CHAIR, "Chair"), self.object(TABLE, "Table")]
        self.pin = {
            "id": PIN,
            "text": "chair?",
            "position": [0, 0, 0],
            "scene_object_id": CHAIR,
            "status": "not_in_progress",
        }
        self.messages = [
            {
                "id": PIN,
                "text": "chair?",
                "created_at": 10,
                "edited_at": None,
                "is_solution": False,
                "annotation": None,
            }
        ]
        self.receipts = {}

    @staticmethod
    def object(object_id, name):
        return {
            "id": object_id,
            "project_id": PROJECT,
            "name": name,
            "position": [0, 1, 2],
            "quaternion": [0, 0, 1, 0],
            "scale": [2, 1, 1],
            "visible": True,
            "parent_id": None,
            "format": "glb",
            "download_url": SECRET_URL,
            "skybox": False,
            "light": None,
            "sort_order": 0,
            "library_asset_id": None,
            "library_asset_file_id": None,
            "primitive": None,
            "extra_url": SECRET_URL,
        }

    def response(self, status, payload):
        return httpx.Response(status, json=payload, headers={"ETag": f'"{self.revision}"'})

    def __call__(self, request):
        assert request.headers["Authorization"] == f"Bearer {TOKEN}"
        assert request.url.host == "127.0.0.1"
        assert not request.url.query
        method, path = request.method, request.url.path
        self.calls.append((method, path))
        if self.override:
            return self.override(request)
        if (method, path) == ("GET", THREAD_ROUTE):
            return self.response(200, {"pin": self.pin, "messages": self.messages})
        if (method, path) == ("GET", OBJECTS_ROUTE):
            if self.other_editor_position is not None:
                self.objects[0]["position"] = self.other_editor_position
                self.other_editor_position = None
                self.revision += 1
            return self.response(200, self.objects)
        if (method, path) == ("GET", PROJECT_ROUTE):
            return self.response(
                200,
                {
                    "id": PROJECT,
                    "name": "Room",
                    "revision": self.revision,
                    "chat_history": [SECRET_URL],
                },
            )
        self.mutations.append(
            (method, path, request.headers["If-Match"], json.loads(request.content))
        )
        if (method, path) == ("PATCH", MOVE_ROUTE):
            if self.patch == "stale":
                return self.response(409, {"code": "revision_conflict", "detail": SECRET_URL})
            if self.patch == "forbidden":
                return self.response(403, {"detail": SECRET_URL})
            if self.patch == "no_commit":
                raise httpx.ReadTimeout(SECRET_URL)
            if self.patch == "other_writer":
                # This agent's PATCH never commits; an editor independently moves the chair.
                self.other_editor_position = json.loads(request.content)["position"]
                raise httpx.ReadTimeout(SECRET_URL)
            if self.patch != "noop":
                self.objects[0].update(json.loads(request.content))
            if self.patch == "scale_changed":
                self.objects[0]["scale"] = [1, 1, 1]
            self.revision += 2 if self.patch == "later_revision" else 1
            if self.patch in {"lost", "later_revision"}:
                raise httpx.ReadTimeout(SECRET_URL)
            if self.patch == "wrong_receipt":
                return self.response(200, self.objects[1])
            receipt = self.response(200, self.objects[0])
            if self.patch == "drifted_after_receipt":
                self.objects[1]["visible"] = False
                self.revision += 1
            return receipt
        if (method, path) == ("POST", THREAD_ROUTE):
            data = json.loads(request.content)
            if self.post == "stale":
                return self.response(409, {"code": "revision_conflict", "detail": SECRET_URL})
            previous = self.receipts.get(data["client_message_id"])
            if previous is not None:
                if previous["text"] != data["text"]:
                    return self.response(409, {"code": "reference_conflict", "detail": SECRET_URL})
                return self.response(201, {"pin": self.pin, "message": previous})
            message = {
                "id": str(uuid4()),
                "text": data["text"],
                "created_at": 20,
                "edited_at": None,
                "is_solution": False,
                "annotation": None,
                "author_kind": "local_agent",
            }
            if self.post != "no_commit":
                self.messages.append(message)
                self.receipts[data["client_message_id"]] = message
                self.revision += 1
            if self.post == "lost":
                raise httpx.ReadTimeout(SECRET_URL)
            return self.response(201, {"pin": self.pin, "message": message})
        pytest.fail(f"Unexpected route: {method} {path}")


@pytest.fixture
def backend(scene, monkeypatch):
    fake = Backend()
    client = httpx.Client

    def direct_client(*args, **kwargs):
        assert kwargs.get("trust_env") is False
        assert kwargs.get("follow_redirects") is False
        assert kwargs.get("proxy") is None
        return client(*args, **kwargs, transport=httpx.MockTransport(fake))

    monkeypatch.setattr(scene.httpx, "Client", direct_client)
    return scene.SceneAPI("http://127.0.0.1:8000/", TOKEN), fake


def test_read_only_routes_project_thread_and_sanitized_scene(backend):
    api, fake = backend
    fake.messages[0]["annotation"] = {
        "version": 1,
        "view_matrix": [1] * 16,
        "projection_matrix": [2] * 16,
        "css_width": 400,
        "css_height": 500,
        "raster_width": 800,
        "raster_height": 1000,
        "ndc_depth": "zero_to_one",
        "image_url": SECRET_URL,
        "strokes": [[[1, 2]]],
    }
    fake.messages[0]["scene_view"] = {
        **fake.messages[0]["annotation"],
        "css_width": 600,
        "view_matrix": [3] * 16,
    }
    thread = api.thread(PROJECT, PIN)
    assert thread["pin"]["id"] == PIN
    assert thread["messages"][0]["annotation"]["projection_matrix"] == [2] * 16
    assert thread["messages"][0]["scene_view"]["view_matrix"] == [3] * 16
    assert thread["messages"][0]["scene_view"]["css_width"] == 600
    assert "strokes" not in thread["messages"][0]["scene_view"]
    scene = api.list_objects(PROJECT)
    assert scene["etag"] == '"8"'
    assert [obj["id"] for obj in scene["objects"]] == [CHAIR, TABLE]
    project = api.project(PROJECT)
    assert project["name"] == "Room"
    assert SECRET_URL not in str((thread, scene, project))
    assert "download_url" not in scene["objects"][0]
    assert fake.calls == [("GET", THREAD_ROUTE), ("GET", OBJECTS_ROUTE), ("GET", PROJECT_ROUTE)]


@pytest.mark.parametrize(
    "origin",
    [
        "http://example.test",
        "http://0.0.0.0",
        "http://localhost.example.test",
        "file:///tmp/api",
        "https://user:pass@example.test",
        "https://@example.test",
        "https://example.test/other",
        "https://example.test?",
        "https://example.test#",
        "https://example.test\\@else.test",
        " https://example.test",
        "https://example.test:0",
        "https://example.test:99999",
        "https://example.test:",
        "https://[::1]unwanted",
        "https://ex%61mple.test",
    ],
)
def test_invalid_origin_rejected_without_leaking_input(scene, origin):
    with pytest.raises(scene.SceneAPIError) as error:
        scene.SceneAPI(origin, TOKEN)
    assert error.value.code == "invalid_origin"
    assert origin not in str(error.value)


@pytest.mark.parametrize(
    "origin", ["https://example.test", "http://127.0.0.2:8080", "http://[::1]"]
)
def test_valid_origins(scene, origin):
    scene.SceneAPI(origin, TOKEN)


def test_verified_absolute_move_preserves_other_transforms_and_rejects_reuse(scene, backend):
    api, fake = backend
    unrelated = deepcopy(fake.objects[1])
    checks = []

    @contextmanager
    def permitted(sending):
        checks.append((sending, tuple(fake.calls)))
        yield True

    moved = api.move_object(PROJECT, CHAIR, [6, 1, 2], '"8"', permitted)
    assert checks == [(True, (("GET", OBJECTS_ROUTE),))]
    assert fake.calls == [("GET", OBJECTS_ROUTE), ("PATCH", MOVE_ROUTE), ("GET", OBJECTS_ROUTE)]
    assert fake.mutations == [("PATCH", MOVE_ROUTE, '"8"', {"position": [6, 1, 2]})]
    assert moved["object"]["position"] == [6, 1, 2]
    assert moved["object"]["quaternion"] == [0, 0, 1, 0]
    assert moved["object"]["scale"] == [2, 1, 1]
    assert moved["etag"] == '"9"' and moved["changed"]
    assert fake.objects[1] == unrelated
    with pytest.raises(scene.SceneAPIError) as error:
        api.move_object(PROJECT, CHAIR, [6, 1, 2], '"8"', permitted)
    assert error.value.code == "stale"
    assert not api.move_object(PROJECT, CHAIR, [6, 1, 2], '"9"', permitted)["changed"]
    assert [sending for sending, _ in checks] == [True, False]
    assert len(fake.mutations) == 1


@pytest.mark.parametrize("patch", ["no_commit", "drifted_after_receipt", "noop"])
def test_uncertain_move_holds_without_second_write(scene, backend, patch):
    api, fake = backend
    fake.patch = patch
    with pytest.raises(scene.SceneAPIError) as error:
        api.move_object(PROJECT, CHAIR, [6, 1, 2], '"8"', allow_write)
    assert error.value.code == "held"
    assert SECRET_URL not in str(error.value)
    assert fake.calls == [("GET", OBJECTS_ROUTE), ("PATCH", MOVE_ROUTE), ("GET", OBJECTS_ROUTE)]


@pytest.mark.parametrize(
    "patch", ["lost", "other_writer", "later_revision", "wrong_receipt", "scale_changed"]
)
def test_observed_position_without_valid_patch_receipt_is_not_attributed(scene, backend, patch):
    api, fake = backend
    fake.patch = patch
    with pytest.raises(scene.SceneAPIError) as error:
        api.move_object(PROJECT, CHAIR, [6, 1, 2], '"8"', allow_write)
    assert error.value.code == "held_observed"
    assert api.list_objects(PROJECT)["objects"][0]["position"] == [6, 1, 2]
    assert len(fake.mutations) == 1


def test_explicit_backend_denial_is_not_reported_as_held_or_success(scene, backend):
    api, fake = backend
    fake.patch = "forbidden"
    with pytest.raises(scene.SceneAPIError) as error:
        api.move_object(PROJECT, CHAIR, [6, 1, 2], '"8"', allow_write)
    assert error.value.code == "forbidden"
    assert fake.calls == [("GET", OBJECTS_ROUTE), ("PATCH", MOVE_ROUTE)]
    assert fake.objects[0]["position"] == [0, 1, 2]


def test_write_race_is_stale_and_does_not_retry(scene, backend):
    api, fake = backend
    fake.patch = "stale"
    with pytest.raises(scene.SceneAPIError) as error:
        api.move_object(PROJECT, CHAIR, [6, 1, 2], '"8"', allow_write)
    assert error.value.code == "stale"
    assert len(fake.mutations) == 1


@pytest.mark.parametrize("op", ["move", "reply"])
def test_permission_is_checked_after_fresh_read_and_blocks_write(scene, backend, op):
    api, fake = backend
    checks = []

    def revoke(sending):
        checks.append((sending, tuple(fake.calls)))
        return nullcontext(False)

    with pytest.raises(scene.SceneAPIError) as error:
        if op == "move":
            api.move_object(PROJECT, CHAIR, [6, 1, 2], '"8"', revoke)
        else:
            api.reply(PROJECT, PIN, CLIENT, "Done", revoke)
    assert error.value.code == "forbidden"
    assert checks == [(True, (("GET", OBJECTS_ROUTE if op == "move" else THREAD_ROUTE),))]
    assert not fake.mutations


@pytest.mark.parametrize(
    "position",
    [
        [True, 1, 2],
        ["1", 1, 2],
        [1, 2],
        {"x": 1, "y": 2, "z": 3},
        [1, 2, float("nan")],
        [float("inf"), 1, 2],
        [1e30, 2, 3],
        [10**500, 2, 3],
    ],
)
def test_invalid_absolute_positions_are_rejected_before_io(scene, backend, position):
    api, fake = backend
    with pytest.raises(scene.SceneAPIError) as error:
        api.move_object(PROJECT, CHAIR, position, '"8"', allow_write)
    assert error.value.code == "invalid_input"
    assert not fake.calls


def test_invalid_route_segments_and_revision_are_rejected_before_io(scene, backend):
    api, fake = backend
    for action in (
        lambda: api.thread(PROJECT, f"{PIN}/../thread"),
        lambda: api.list_objects(f"//outside.test/{PROJECT}"),
        lambda: api.move_object(PROJECT, f"{CHAIR}?a=b", [1, 2, 3], '"8"', allow_write),
        lambda: api.move_object(PROJECT, CHAIR, [1, 2, 3], "*", allow_write),
        lambda: api.reply(PROJECT, PIN, "not-a-uuid", "Done", allow_write),
        lambda: api.reply(PROJECT, PIN, CLIENT, "A" * 2001, allow_write),
    ):
        with pytest.raises(scene.SceneAPIError) as error:
            action()
        assert error.value.code == "invalid_input"
    assert not fake.calls


def test_unknown_or_wrong_project_object_cannot_be_moved(scene, backend):
    api, fake = backend
    with pytest.raises(scene.SceneAPIError) as error:
        api.move_object(PROJECT, OTHER, [1, 2, 3], '"8"', allow_write)
    assert error.value.code == "not_found"
    fake.objects[0]["project_id"] = OTHER
    with pytest.raises(scene.SceneAPIError) as error:
        api.move_object(PROJECT, CHAIR, [1, 2, 3], '"8"', allow_write)
    assert error.value.code == "bad_response"
    assert not fake.mutations


def test_reply_requires_matching_pin_and_authoritative_local_agent_readback(scene, backend):
    api, fake = backend
    first = api.reply(PROJECT, PIN, CLIENT, "  Готово.  ", allow_write)
    assert first["text"] == "Готово." and first["author_kind"] == "local_agent"
    assert fake.calls == [("GET", THREAD_ROUTE), ("POST", THREAD_ROUTE), ("GET", THREAD_ROUTE)]
    again = api.reply(PROJECT, PIN, CLIENT, "Готово.", allow_write)
    assert again["id"] == first["id"]
    assert len(fake.messages) == 2 and fake.revision == 9
    assert fake.mutations[0] == (
        "POST",
        THREAD_ROUTE,
        '"8"',
        {"client_message_id": CLIENT, "text": "Готово."},
    )
    with pytest.raises(scene.SceneAPIError) as error:
        api.reply(PROJECT, PIN, CLIENT, "Different", allow_write)
    assert error.value.code == "conflict"
    assert SECRET_URL not in str(error.value)
    fake.pin["id"] = OTHER
    with pytest.raises(scene.SceneAPIError) as error:
        api.thread(PROJECT, PIN)
    assert error.value.code == "bad_response"


@pytest.mark.parametrize("post", ["no_commit", "lost"])
def test_unverified_reply_is_held_without_automatic_retry(scene, backend, post):
    api, fake = backend
    fake.post = post
    with pytest.raises(scene.SceneAPIError) as error:
        api.reply(PROJECT, PIN, CLIENT, "Done", allow_write)
    assert error.value.code == "held"
    assert len(fake.mutations) == 1
    assert len(fake.messages) == (2 if post == "lost" else 1)


def test_no_redirect_follow_or_server_error_leak(scene, backend):
    api, fake = backend
    fake.override = lambda _: httpx.Response(307, headers={"Location": SECRET_URL}, text=TOKEN)
    with pytest.raises(scene.SceneAPIError) as error:
        api.thread(PROJECT, PIN)
    assert error.value.code == "redirect"
    assert fake.calls == [("GET", THREAD_ROUTE)]
    assert SECRET_URL not in str(error.value) and TOKEN not in str(error.value)
    fake.override = lambda _: httpx.Response(401, text=TOKEN)
    with pytest.raises(scene.SceneAPIError) as error:
        api.thread(PROJECT, PIN)
    assert error.value.code == "forbidden" and TOKEN not in str(error.value)


def test_real_loopback_ignores_environment_proxy_and_same_origin_redirect(scene, monkeypatch):
    calls = []

    class Redirect(BaseHTTPRequestHandler):
        def do_GET(self):
            calls.append((self.path, self.headers.get("Authorization")))
            self.send_response(307)
            self.send_header("Location", "/another-route")
            self.end_headers()

        def log_message(self, format, *args):
            pass

    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:1")
    monkeypatch.setenv("ALL_PROXY", "http://127.0.0.1:1")
    monkeypatch.setenv("NO_PROXY", "")
    with HTTPServer(("127.0.0.1", 0), Redirect) as server:
        worker = Thread(target=server.serve_forever)
        worker.start()
        try:
            api = scene.SceneAPI(f"http://127.0.0.1:{server.server_port}", TOKEN)
            with pytest.raises(scene.SceneAPIError) as error:
                api.thread(PROJECT, PIN)
            assert error.value.code == "redirect"
        finally:
            server.shutdown()
            worker.join()
    assert calls == [(THREAD_ROUTE, f"Bearer {TOKEN}")]


def test_stale_reply_is_not_replayed(scene, backend):
    api, fake = backend
    fake.post = "stale"
    with pytest.raises(scene.SceneAPIError) as error:
        api.reply(PROJECT, PIN, CLIENT, "Done", allow_write)
    assert error.value.code == "stale"
    assert fake.calls == [("GET", THREAD_ROUTE), ("POST", THREAD_ROUTE)]
    assert len(fake.messages) == 1


def test_overlarge_object_list_never_returns_a_partial_scene(scene, backend):
    api, fake = backend
    fake.objects = [fake.object(str(uuid4()), "Chair") for _ in range(129)]
    with pytest.raises(scene.SceneAPIError) as error:
        api.list_objects(PROJECT)
    assert error.value.code == "response_too_large"


class Oversized(httpx.SyncByteStream):
    def __iter__(self):
        yield b" " * (1024 * 1024)
        yield b" " * (1024 * 1024)
        yield b" " * (1024 * 1024)
        pytest.fail("Oversized response should have stopped streaming")


def test_response_limit_is_enforced_without_content_length(scene, backend):
    api, fake = backend
    fake.override = lambda _: httpx.Response(200, stream=Oversized(), headers={"ETag": '"8"'})
    with pytest.raises(scene.SceneAPIError) as error:
        api.list_objects(PROJECT)
    assert error.value.code == "response_too_large"


def test_private_key_file_requires_owner_safe_regular_file(scene, tmp_path, monkeypatch):
    key = tmp_path / "agent.key"
    key.write_text(TOKEN + "\n")
    key.chmod(0o600)
    assert scene.read_private_token(key) == TOKEN
    symlink = tmp_path / "alias"
    symlink.symlink_to(key)
    fifo = tmp_path / "fifo"
    os.mkfifo(fifo, 0o600)
    for invalid in [symlink, fifo, tmp_path, tmp_path / "missing"]:
        with pytest.raises(scene.SceneAPIError) as error:
            scene.read_private_token(invalid)
        assert error.value.code == "invalid_token"
        assert str(invalid) not in str(error.value)
    key.chmod(0o640)
    with pytest.raises(scene.SceneAPIError):
        scene.read_private_token(key)
    key.chmod(0o600)
    with monkeypatch.context() as owner:
        other_uid = os.geteuid() + 1
        owner.setattr(scene.os, "geteuid", lambda: other_uid)
        with pytest.raises(scene.SceneAPIError):
            scene.read_private_token(key)
    key.write_text(TOKEN + "\nBearer unrelated")
    with pytest.raises(scene.SceneAPIError) as error:
        scene.read_private_token(key)
    assert TOKEN not in str(error.value)
