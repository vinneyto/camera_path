"""Narrow HTTP client for the Camera Path Gateway adapter.

The adapter supplies trusted project/thread IDs and the current event's write
fence. The model never supplies an origin, a credential, or an HTTP route.
"""

import json
import os
import re
import stat
from collections.abc import Callable, Iterator
from contextlib import AbstractContextManager, ExitStack, contextmanager, nullcontext
from ipaddress import ip_address
from sys import float_info
from time import monotonic
from typing import Any

import httpx

_API_PREFIX = "/api/v1/projects"
_HTTP_TIMEOUT = 5.0
_MAX_RESPONSE_BYTES = 2 * 1024**2
_MAX_OBJECTS = 128
_MAX_POSITION = 1_000_000  # Local scene units, per coordinate.
_MAX_COMMENT = 2000  # Camera Path's CommentText contract.
_MAX_TOKEN_FILE_BYTES = 128
_TOKEN = re.compile(r"cpkey_[A-Za-z0-9_-]{43}")  # camera-path-agent-bootstrap wire format.
_UUID = re.compile(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}")
_ETAG = re.compile(r'"(0|[1-9][0-9]{0,18})"')
_ORIGIN = re.compile(r"(https?)://(\[[0-9a-fA-F:.]+\]|[a-zA-Z0-9.-]+)(?::([0-9]{1,5}))?/?")
_DNS_LABEL = re.compile(r"[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?")
_AMBIGUOUS = {"unavailable", "bad_response", "response_too_large", "redirect"}
WriteFence = Callable[[bool], AbstractContextManager[bool]]


class SceneAPIError(RuntimeError):
    """An allowlisted code, never a backend error body or transport traceback."""

    def __init__(self, code: str):
        self.code = code
        super().__init__(code)


def _token(value: str) -> str:
    if not isinstance(value, str) or not _TOKEN.fullmatch(value):
        raise SceneAPIError("invalid_token")
    return value


def read_private_token(path: str | os.PathLike[str]) -> str:
    """Read the raw token file written by camera-path-agent-bootstrap on Linux."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
        with os.fdopen(fd, "rb") as source:
            info = os.fstat(source.fileno())
            if (
                not stat.S_ISREG(info.st_mode)
                or info.st_uid != os.geteuid()
                or info.st_mode & 0o077
            ):
                raise SceneAPIError("invalid_token")
            raw = source.read(_MAX_TOKEN_FILE_BYTES + 1)
        if len(raw) > _MAX_TOKEN_FILE_BYTES:
            raise SceneAPIError("invalid_token")
        return _token(raw.strip().decode("ascii"))
    except (OSError, ValueError, TypeError):
        raise SceneAPIError("invalid_token") from None


def _origin(value: str) -> str:
    match = _ORIGIN.fullmatch(value) if isinstance(value, str) and len(value) <= 270 else None
    if match is None:
        raise SceneAPIError("invalid_origin")
    scheme, host, port = match.groups()
    if port is not None and not 1 <= int(port) <= 65535:
        raise SceneAPIError("invalid_origin")
    if host.startswith("[") or scheme == "http":
        try:
            address = ip_address(host.strip("[]"))
        except ValueError:
            raise SceneAPIError("invalid_origin") from None
        if (host.startswith("[") and address.version != 6) or (
            scheme == "http" and not address.is_loopback
        ):
            raise SceneAPIError("invalid_origin")
    elif len(host) > 253 or not all(_DNS_LABEL.fullmatch(label) for label in host.split(".")):
        raise SceneAPIError("invalid_origin")
    # Cleartext must use a literal loopback address, not a DNS alias.
    return value.rstrip("/")


def _uuid(value: Any, code: str = "invalid_input") -> str:
    if not isinstance(value, str) or not _UUID.fullmatch(value):
        raise SceneAPIError(code)
    return value


def _revision(etag: Any, code: str = "bad_response") -> int:
    match = _ETAG.fullmatch(etag) if isinstance(etag, str) else None
    if match is None or int(match[1]) > 2**63 - 1:
        raise SceneAPIError(code)
    return int(match[1])


def _vector(
    value: Any, count: int, code: str = "bad_response", limit: float = float_info.max
) -> list[float]:
    if (
        not isinstance(value, (list, tuple))
        or len(value) != count
        or any(type(item) not in (int, float) or not -limit <= item <= limit for item in value)
    ):
        raise SceneAPIError(code)
    return list(value)


def _text(value: Any, limit: int, code: str = "bad_response") -> str:
    if not isinstance(value, str) or not 1 <= len(value) <= limit:
        raise SceneAPIError(code)
    try:
        value.encode("utf-8")
    except UnicodeError:
        raise SceneAPIError(code) from None
    return value


def _record(value: Any) -> dict:
    if not isinstance(value, dict):
        raise SceneAPIError("bad_response")
    return value


def _optional_id(value: Any) -> str | None:
    return None if value is None else _uuid(value, "bad_response")


def _scene_object(raw: Any, project_id: str) -> dict:
    obj = _record(raw)
    if obj.get("project_id") != project_id or type(obj.get("visible")) is not bool:
        raise SceneAPIError("bad_response")
    return {
        "id": _uuid(obj.get("id"), "bad_response"),
        "project_id": project_id,
        "name": _text(obj.get("name"), 200),
        "position": _vector(obj.get("position"), 3),
        "quaternion": _vector(obj.get("quaternion"), 4),
        "scale": _vector(obj.get("scale"), 3),
        "parent_id": _optional_id(obj.get("parent_id")),
        "visible": obj["visible"],
    }


def _pin(raw: Any, expected_pin_id: str) -> dict:
    pin = _record(raw)
    if pin.get("id") != expected_pin_id or pin.get("status") not in (
        "not_in_progress",
        "in_progress",
        "done",
    ):
        raise SceneAPIError("bad_response")
    return {
        "id": expected_pin_id,
        "text": _text(pin.get("text"), _MAX_COMMENT),
        "status": pin["status"],
        "position": _vector(pin.get("position"), 3),
        "scene_object_id": _optional_id(pin.get("scene_object_id")),
    }


def _camera(raw: Any, *, scene_view: bool = False) -> dict | None:
    if raw is None:
        return None
    data = _record(raw)
    view = _vector(data.get("view_matrix"), 16)
    projection = _vector(data.get("projection_matrix"), 16)
    if (
        type(data.get("version")) is not int
        or data["version"] != 1
        or data.get("ndc_depth") not in ("minus_one_to_one", "zero_to_one")
    ):
        raise SceneAPIError("bad_response")
    dimensions = {}
    for key, limit in (
        ("css_width", 8192),
        ("css_height", 8192),
        ("raster_width", 4096),
        ("raster_height", 4096),
    ):
        value = data.get(key)
        if value is None or type(value) not in (int, float) or not 0 < value <= limit:
            raise SceneAPIError("bad_response")
        dimensions[key] = value
    if scene_view and (
        type(dimensions["raster_width"]) is not int
        or type(dimensions["raster_height"]) is not int
        or dimensions["raster_width"] * dimensions["raster_height"] > 12_000_000
    ):
        raise SceneAPIError("bad_response")
    return {
        "version": 1,
        "view_matrix": view,
        "projection_matrix": projection,
        "ndc_depth": data["ndc_depth"],
        **dimensions,
    }


def _message(raw: Any) -> dict:
    msg = _record(raw)
    author, solution = msg.get("author_kind"), msg.get("is_solution")
    if author not in (None, "local_agent") or type(solution) is not bool:
        raise SceneAPIError("bad_response")
    times = {key: msg.get(key) for key in ("created_at", "edited_at")}
    if any(v is not None and (type(v) is not int or not 0 <= v < 2**63) for v in times.values()):
        raise SceneAPIError("bad_response")
    return {
        "id": _uuid(msg.get("id"), "bad_response"),
        "text": _text(msg.get("text"), _MAX_COMMENT),
        "is_solution": solution,
        "author_kind": author,
        "annotation": _camera(msg.get("annotation")),
        "scene_view": _camera(msg.get("scene_view"), scene_view=True),
        **times,
    }


@contextmanager
def _permit(permitted: WriteFence | None, *, sending: bool) -> Iterator[None]:
    if permitted is None:
        raise SceneAPIError("forbidden")
    with ExitStack() as stack:
        try:
            granted = stack.enter_context(permitted(sending))
        except Exception:  # noqa: BLE001 - a failing authorization callback must fail closed.
            raise SceneAPIError("forbidden") from None
        if granted is not True:
            raise SceneAPIError("forbidden")
        yield


def _body(response: httpx.Response, deadline: float) -> Any:
    if response.headers.get("Content-Encoding", "identity").lower() != "identity":
        raise SceneAPIError("bad_response")
    length = response.headers.get("Content-Length")
    if length is not None:
        if not re.fullmatch(r"[0-9]{1,19}", length):
            raise SceneAPIError("bad_response")
        if int(length) > _MAX_RESPONSE_BYTES:
            raise SceneAPIError("response_too_large")
    body = bytearray()
    for chunk in response.iter_bytes():
        if monotonic() > deadline:
            raise SceneAPIError("unavailable")
        if len(body) + len(chunk) > _MAX_RESPONSE_BYTES:
            raise SceneAPIError("response_too_large")
        body.extend(chunk)
    try:
        return json.loads(body)
    except (ValueError, RecursionError):
        raise SceneAPIError("bad_response") from None


class SceneAPI:
    def __init__(self, base_url: str, token: str):
        self._origin = _origin(base_url)
        self._token = _token(token)

    def _request(
        self,
        method: str,
        path: str,
        status: int,
        *,
        payload: dict | None = None,
        etag: str | None = None,
        permitted: WriteFence | None = None,
    ) -> tuple[Any, str]:
        # Every public method builds a fixed path from validated UUID segments.
        headers = {
            "Authorization": f"Bearer {self._token}",
            "Accept": "application/json",
            "Accept-Encoding": "identity",
            "Cache-Control": "no-cache, no-store",
        }
        if method != "GET":
            if etag is None:
                raise SceneAPIError("invalid_input")
            headers["If-Match"] = etag
        try:
            with httpx.Client(
                trust_env=False, follow_redirects=False, timeout=_HTTP_TIMEOUT
            ) as client:
                request = client.build_request(
                    method, self._origin + path, headers=headers, json=payload
                )
                fence = nullcontext() if method == "GET" else _permit(permitted, sending=True)
                # The ticket covers transmission through response headers, but not the
                # authorization preflight, response body, or subsequent readback.
                with fence:
                    deadline = monotonic() + _HTTP_TIMEOUT
                    response = client.send(request, stream=True)
                try:
                    actual = response.status_code
                    if actual == status:
                        received_etag = response.headers.get("ETag")
                        if received_etag is None:
                            raise SceneAPIError("bad_response")
                        _revision(received_etag)
                        return _body(response, deadline), received_etag
                    if actual in (401, 403):
                        raise SceneAPIError("forbidden")
                    if actual == 404:
                        raise SceneAPIError("not_found")
                    if actual == 409:
                        error = _record(_body(response, deadline))
                        raise SceneAPIError(
                            "stale" if error.get("code") == "revision_conflict" else "conflict"
                        )
                    if 300 <= actual < 400:
                        raise SceneAPIError("redirect")
                    if actual >= 500 or actual == 408:
                        raise SceneAPIError("unavailable")
                    if 400 <= actual < 500:
                        raise SceneAPIError("rejected")
                    raise SceneAPIError("bad_response")
                finally:
                    response.close()
        except (httpx.HTTPError, httpx.InvalidURL, OSError):
            raise SceneAPIError("unavailable") from None

    @staticmethod
    def _project_path(project_id: str) -> str:
        return f"{_API_PREFIX}/{_uuid(project_id)}"

    def project(self, project_id: str) -> dict:
        raw, etag = self._request("GET", self._project_path(project_id), 200)
        obj = _record(raw)
        revision = _revision(etag)
        if (
            obj.get("id") != project_id
            or type(obj.get("revision")) is not int
            or (obj["revision"] != revision)
        ):
            raise SceneAPIError("bad_response")
        return {
            "id": project_id,
            "name": _text(obj.get("name"), 128),
            "revision": revision,
            "etag": etag,
        }

    def _thread_path(self, project_id: str, pin_id: str) -> str:
        return f"{self._project_path(project_id)}/comment-pins/{_uuid(pin_id)}/thread"

    def _thread(self, path: str, pin_id: str) -> tuple[dict, str]:
        raw, etag = self._request("GET", path, 200)
        thread = _record(raw)
        if not isinstance(thread.get("messages"), list):
            raise SceneAPIError("bad_response")
        pin = _pin(thread.get("pin"), pin_id)
        messages = [_message(item) for item in thread["messages"]]
        if len({msg["id"] for msg in messages}) != len(messages):
            raise SceneAPIError("bad_response")
        return {"pin": pin, "messages": messages}, etag

    def thread(self, project_id: str, pin_id: str) -> dict:
        return self._thread(self._thread_path(project_id, pin_id), pin_id)[0]

    def list_objects(self, project_id: str) -> dict:
        path = f"{self._project_path(project_id)}/scene-objects"
        raw, etag = self._request("GET", path, 200)
        if not isinstance(raw, list):
            raise SceneAPIError("bad_response")
        if len(raw) > _MAX_OBJECTS:
            raise SceneAPIError("response_too_large")
        objects = [_scene_object(item, project_id) for item in raw]
        if len({obj["id"] for obj in objects}) != len(objects):
            raise SceneAPIError("bad_response")
        return {"objects": objects, "etag": etag}

    def move_object(
        self,
        project_id: str,
        object_id: str,
        position: list[float],
        etag: str,
        permitted: WriteFence,
    ) -> dict:
        path = f"{self._project_path(project_id)}/scene-objects/{_uuid(object_id)}"
        position = _vector(position, 3, "invalid_input", _MAX_POSITION)
        next_etag = f'"{_revision(etag, "invalid_input") + 1}"'
        _revision(next_etag, "invalid_input")
        initial = self.list_objects(project_id)
        if initial["etag"] != etag:
            raise SceneAPIError("stale")
        before = {obj["id"]: obj for obj in initial["objects"]}
        if object_id not in before:
            raise SceneAPIError("not_found")
        obj = before[object_id]
        if obj["position"] == position:
            with _permit(permitted, sending=False):
                return {"object": obj, "etag": etag, "changed": False}
        before[object_id] = {**obj, "position": position}
        confirmed_receipt = False
        try:
            receipt, written_etag = self._request(
                "PATCH", path, 200, payload={"position": position}, etag=etag, permitted=permitted
            )
            confirmed_receipt = (
                written_etag == next_etag
                and _scene_object(receipt, project_id) == before[object_id]
            )
        except SceneAPIError as error:
            if error.code not in _AMBIGUOUS:
                raise
        # Never repeat a PATCH. Even an exact next revision with the requested position
        # could have been written by another editor if this request lacks a valid receipt.
        try:
            current = self.list_objects(project_id)
        except SceneAPIError:
            raise SceneAPIError("held") from None
        after = {obj["id"]: obj for obj in current["objects"]}
        if not confirmed_receipt:
            observed = after.get(object_id, {}).get("position") == position
            raise SceneAPIError("held_observed" if observed else "held")
        if current["etag"] != next_etag or before != after:
            raise SceneAPIError("held")
        return {"object": after[object_id], "etag": next_etag, "changed": True}

    def reply(
        self,
        project_id: str,
        pin_id: str,
        client_message_id: str,
        text: str,
        permitted: WriteFence,
    ) -> dict:
        path = self._thread_path(project_id, pin_id)
        client_message_id = _uuid(client_message_id)
        text = _text(text.strip() if isinstance(text, str) else text, _MAX_COMMENT, "invalid_input")
        _, etag = self._thread(path, pin_id)
        try:
            receipt, written_etag = self._request(
                "POST",
                path,
                201,
                payload={"client_message_id": client_message_id, "text": text},
                etag=etag,
                permitted=permitted,
            )
        except SceneAPIError as error:
            if error.code not in _AMBIGUOUS:
                raise
            # The thread omits client_message_id. Similar text cannot identify the
            # receipt, even if it is the only matching text. Do not retry the POST.
            raise SceneAPIError("held") from None
        try:
            receipt = _record(receipt)
            _pin(receipt.get("pin"), pin_id)
            message = _message(receipt.get("message"))
            if (
                message["author_kind"] != "local_agent"
                or message["text"] != text
                or message["is_solution"]
                or message["annotation"] is not None
                or message["scene_view"] is not None
                or _revision(written_etag) < _revision(etag)
            ):
                raise SceneAPIError("bad_response")
            current, current_etag = self._thread(path, pin_id)
        except SceneAPIError:
            raise SceneAPIError("held") from None
        if _revision(current_etag) < _revision(written_etag) or message not in current["messages"]:
            raise SceneAPIError("held")
        return message
