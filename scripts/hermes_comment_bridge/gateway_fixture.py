"""Loopback peers for the real Gateway acceptance probe; no model account needed."""

import json
import threading
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import cast

import httpx

MODEL = "camera-path-acceptance-local"
MODEL_KEY = "synthetic-loopback-only"
LIST = "camera_path_list_scene_objects"
MOVE = "camera_path_move_scene_object"
FIRST = "подвинь кресло"
SECOND = "ещё чуть левее"
SEPARATE = "Это заметка для другой ветки, ничего не меняй."
DISABLED = "Не обрабатывай эту заметку задним числом."
FIRST_REPLY = "Кресло подвинуто."
SECOND_REPLY = "Кресло сдвинуто ещё немного левее."
VERIFIED_MOVE_REPLY = "Положение объекта изменено и проверено."
SEPARATE_PROSE = "Принято, ничего не меняю."
SEPARATE_REPLY = (
    f"Агент не изменял сцену.\n\nОтвет модели (не запись об изменении сцены):\n│ {SEPARATE_PROSE}"
)
MEDIA_TOKEN = "MEDIA:/some/dummy/extensionless-path"
START = [4, 2, 1]
AFTER_FIRST = [3, 2, 1]
AFTER_SECOND = [3, 2, 1.25]
FIRST_VIEW = {
    "version": 1,
    "css_width": 640,
    "css_height": 480,
    "raster_width": 1280,
    "raster_height": 960,
    "view_matrix": [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -4, -2, -6, 1],
    "projection_matrix": [1, 0, 0, 0, 0, 2, 0, 0, 0.1, -0.2, -1.02, -1, 0, 0, -0.02, 0],
    "ndc_depth": "minus_one_to_one",
}
SECOND_VIEW = {
    **FIRST_VIEW,
    "css_width": 720,
    "raster_width": 1440,
    # This camera looks along -X: screen-left is +Z, not world -X.
    "view_matrix": [0, 0, 1, 0, 0, 1, 0, 0, -1, 0, 0, 0, 1, -2, -8, 1],
    "projection_matrix": [1, 0, 0, 0, 0, 2, 0, 0, -0.2, 0.15, -1.01, -1, 0, 0, -0.01, 0],
    "ndc_depth": "zero_to_one",
}


def _content(message):
    value = message.get("content")
    if isinstance(value, list):
        return "\n".join(block.get("text", "") for block in value if isinstance(block, dict))
    return value or ""


def _call(turn, name, arguments):
    return {
        "role": "assistant",
        "content": MEDIA_TOKEN,
        "tool_calls": [
            {
                "id": f"call_{turn}_{name}",
                "type": "function",
                "function": {"name": name, "arguments": json.dumps(arguments)},
            }
        ],
    }


def _text(text):
    return {"role": "assistant", "content": text}


def _function(messages, name):
    calls = [
        c["function"]
        for m in messages
        if m["role"] == "assistant"
        for c in m.get("tool_calls") or []
        if c["function"]["name"] == name
    ]
    (call,) = calls
    return json.loads(call["arguments"])


def comment_context(message):
    marker = "Camera Path comment (JSON):\n"
    _, found, context = _content(message).partition(marker)
    assert found, "the latest message has no Camera Path context"
    payload, _ = json.JSONDecoder().raw_decode(context)
    return payload


def response(body):
    """Use actual tool results and prior assistant history, never preseed a chair ID."""
    assert body["model"] == MODEL, "wrong model"
    assert not body.get("stream"), "dedicated profile must not stream raw provider output"
    names = {t["function"]["name"] for t in body["tools"]}
    assert len(body["tools"]) == 2 and names == {LIST, MOVE}, (
        f"unexpected model tool scope: {sorted(names)}"
    )
    messages = body["messages"]
    assert all(
        MEDIA_TOKEN not in _content(message)
        for message in messages
        if message["role"] == "assistant"
    ), "a raw media directive reached model history"
    assert not any(
        part.get("type") in {"image", "image_url", "input_image"}
        for message in messages
        for part in (message["content"] if isinstance(message.get("content"), list) else [])
        if isinstance(part, dict)
    ), "default comment profile forwarded private annotation pixels"
    last_user = max(i for i, m in enumerate(messages) if m["role"] == "user")
    previous, current, latest = (
        messages[:last_user],
        messages[last_user + 1 :],
        messages[-1],
    )
    text = _content(messages[last_user])
    # The latest user's context may quote older messages; prefer the follow-up.
    if SEPARATE in text:
        assert not current
        wire = json.dumps(messages, ensure_ascii=False)
        assert FIRST not in wire and SECOND not in wire, "history leaked between pins"
        context = comment_context(messages[last_user])
        assert context["annotation_present"] and not context["image_attached"]
        assert context["camera_and_viewport"]["raster_width"] == 32
        assert "png_base64" not in wire and "thumbnail_url" not in wire
        return _text(f"{SEPARATE_PROSE}\n{MEDIA_TOKEN}")
    assert DISABLED not in text, "a disabled event reached the provider"
    follow_up = SECOND in text
    assert follow_up or FIRST in text, "unexpected comment (or self-trigger)"
    context = comment_context(messages[last_user])
    assert context["image_mode"] == "metadata-only" and context["image_attached"] is False
    assert context["annotation_present"] is False
    assert context["camera_and_viewport"] == (SECOND_VIEW if follow_up else FIRST_VIEW)
    turn = 2 if follow_up else 1
    target = AFTER_SECOND if follow_up else AFTER_FIRST
    if follow_up:
        assert any(
            m["role"] == "assistant" and _content(m) == VERIFIED_MOVE_REPLY for m in previous
        ), "the original verified assistant reply was not restored"
        assert all(_content(m) != FIRST_REPLY for m in previous if m["role"] == "assistant"), (
            "raw model prose was stored instead of the verified receipt"
        )
        prior_move = _function(previous, MOVE)
        assert prior_move["position"] == AFTER_FIRST
    else:
        prior_move = None
    if not current:
        return _call(turn, LIST, {})
    assert latest["role"] == "tool", "expected the actual Hermes tool result"
    result = json.loads(_content(latest))
    assert isinstance(result, dict), "expected a structured tool result"
    assert not result.get("error"), f"scene tool refused: {result.get('error')}"
    assert _function(current, LIST) == {}
    if latest["tool_call_id"] == f"call_{turn}_{LIST}":
        (chair,) = [row for row in result["objects"] if row["name"].startswith("Кресло")]
        if prior_move:
            assert chair["id"] == prior_move["object_id"] and chair["position"] == AFTER_FIRST
            view = context["camera_and_viewport"]["view_matrix"]
            position = [
                value - 0.25 * view[axis * 4] for axis, value in enumerate(chair["position"])
            ]
        else:
            assert chair["position"] == START
            position = target
        assert isinstance(result["etag"], str) and result["etag"], "missing scene revision"
        return _call(
            turn,
            MOVE,
            {
                "object_id": chair["id"],
                "position": position,
                "etag": result["etag"],
            },
        )
    assert latest["tool_call_id"] == f"call_{turn}_{MOVE}"
    move = _function(current, MOVE)
    assert move["position"] == target
    assert result.get("changed") is True and result["object"]["id"] == move["object_id"]
    assert result["object"]["position"] == target and result["etag"] != move["etag"]
    return _text(SECOND_REPLY if follow_up else FIRST_REPLY)


class LocalServer(ThreadingHTTPServer):
    requests: list
    errors: list
    authorization: str
    project: str
    client: httpx.Client


class QuietHandler(BaseHTTPRequestHandler):
    @property
    def fixture(self):
        return cast(LocalServer, self.server)

    def log_message(self, format, *args):
        pass

    def reply(self, status, payload, kind="application/json", etag=None):
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(payload)))
        if etag is not None:
            self.send_header("ETag", etag)
        self.end_headers()
        self.wfile.write(payload)


class Model(QuietHandler):
    def do_POST(self):
        try:
            assert self.path == "/v1/chat/completions", f"unexpected model route: {self.path}"
            assert self.headers.get("Authorization") == f"Bearer {MODEL_KEY}", "wrong model key"
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            self.fixture.requests.append(body)
            message = response(body)
        except (AssertionError, KeyError, ValueError, TypeError) as error:
            self.fixture.errors.append(str(error))
            self.reply(400, b'{"error":{"message":"Loopback model assertion failed"}}')
            return
        calls = message.get("tool_calls")
        finish = "tool_calls" if calls else "stop"
        usage = {"prompt_tokens": 30, "completion_tokens": 10, "total_tokens": 40}
        if body.get("stream"):
            delta = message if not calls else {**message, "tool_calls": [{"index": 0, **calls[0]}]}
            chunk = {
                "id": "chatcmpl-fixture",
                "object": "chat.completion.chunk",
                "model": MODEL,
            }
            entries = [
                {
                    **chunk,
                    "choices": [{"index": 0, "finish_reason": None, "delta": delta}],
                },
                {
                    **chunk,
                    "choices": [{"index": 0, "finish_reason": finish, "delta": {}}],
                },
                {**chunk, "choices": [], "usage": usage},
            ]
            stream = "".join(f"data: {json.dumps(item)}\n\n" for item in entries)
            self.reply(200, (stream + "data: [DONE]\n\n").encode(), "text/event-stream")
        else:
            self.reply(
                200,
                json.dumps(
                    {
                        "id": "chatcmpl-fixture",
                        "object": "chat.completion",
                        "created": 0,
                        "model": MODEL,
                        "choices": [{"index": 0, "message": message, "finish_reason": finish}],
                        "usage": usage,
                    }
                ).encode(),
            )


class APIObserver(QuietHandler):
    """Forward unchanged writes to real Camera Path and record only the synthetic operation."""

    def forward(self):
        if self.headers.get("Authorization") != self.fixture.authorization:
            self.reply(401, b"{}")
            return
        if not (
            self.path == self.fixture.project or self.path.startswith(self.fixture.project + "/")
        ):
            self.reply(403, b"{}")
            return
        payload = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        headers = {
            key: self.headers[key]
            for key in ("Authorization", "If-Match", "Content-Type")
            if key in self.headers
        }
        result = self.fixture.client.request(
            self.command, self.path, headers=headers, content=payload
        )
        self.fixture.requests.append(
            {
                "method": self.command,
                "path": self.path,
                "tag": self.headers.get("If-Match"),
                "body": json.loads(payload) if payload else None,
                "status": result.status_code,
            }
        )
        self.reply(
            result.status_code,
            result.content,
            result.headers.get("Content-Type", ""),
            result.headers.get("ETag"),
        )

    do_GET = do_POST = do_PATCH = forward


@contextmanager
def _peer(handler, **state):
    with LocalServer(("127.0.0.1", 0), handler) as server:
        server.requests = []
        for key, value in state.items():
            setattr(server, key, value)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield server, f"http://127.0.0.1:{server.server_port}"
        finally:
            server.shutdown()
            thread.join(timeout=5)


def model_peer():
    return _peer(Model, errors=[])


@contextmanager
def observe_api(url, project, token_file):
    assert url.startswith("http://127.0.0.1:")
    with (
        httpx.Client(base_url=url, trust_env=False, timeout=10) as client,
        _peer(
            APIObserver,
            client=client,
            project=project,
            authorization="Bearer " + token_file.read_text().strip(),
        ) as observed,
    ):
        yield observed
