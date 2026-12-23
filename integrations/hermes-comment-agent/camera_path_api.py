"""Bound Camera Path HTTP client. Tools never construct arbitrary requests."""

import hashlib
import json
import re
from urllib.error import HTTPError, URLError
from urllib.parse import urljoin, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


class Rejected(ValueError):
    """Safe, operator/model-facing error without credentials or URLs."""


class HttpFailure(Rejected):
    def __init__(self, status):
        self.status = status
        super().__init__(f"HTTP {status}" if status else "Transport outcome unknown")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def identifier(value):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value):
        raise Rejected("Invalid Camera Path identifier")
    return value


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def without_urls(value):
    if isinstance(value, dict):
        return {key: without_urls(item) for key, item in value.items() if not key.endswith("_url")}
    if isinstance(value, list):
        return [without_urls(item) for item in value]
    return value


def origin(value):
    parsed = urlsplit(value)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username or parsed.password:
        raise Rejected("Invalid configured HTTP origin")
    if parsed.scheme == "http" and parsed.hostname != "127.0.0.1":
        raise Rejected("Plain HTTP is allowed only on 127.0.0.1")
    return f"{parsed.scheme}://{parsed.netloc}"


class CameraPath:
    def __init__(self, base, token, project, thread, asset_origins=()):
        self.base = origin(base)
        if base.rstrip("/") != self.base:
            raise Rejected("Camera Path API must be configured as an origin")
        self.token = token
        self.project_id = identifier(project)
        self.thread_id = identifier(thread)
        self.project = f"/api/v1/projects/{self.project_id}"
        self.thread = f"{self.project}/comment-pins/{self.thread_id}/thread"
        self.proposal = self.thread + "/scene-diff"
        self.asset_origins = {origin(item) for item in asset_origins}
        self.opener = build_opener(NoRedirect())

    def _http(self, method, url, *, auth=False, data=None, headers=None, limit=8 << 20):
        headers = dict(headers or {})
        if auth:
            headers["Authorization"] = f"Bearer {self.token}"
        if isinstance(data, dict):
            headers["Content-Type"] = "application/json"
            data = json.dumps(data, allow_nan=False).encode()
        request = Request(url, method=method, headers=headers, data=data)
        try:
            with self.opener.open(request, timeout=15) as result:
                payload = result.read(limit + 1)
                if len(payload) > limit:
                    raise Rejected("Response exceeds the job limit")
                return payload, result.headers
        except HTTPError as err:
            err.close()
            raise HttpFailure(err.code) from None
        except (URLError, OSError):
            raise HttpFailure(None) from None

    def json(self, method, path, body=None, etag=None):
        if not path.startswith("/api/v1/") or "\\" in path:
            raise Rejected("Invalid Camera Path path")
        data, headers = self._http(
            method, self.base + path, auth=True, data=body,
            headers={"If-Match": etag} if etag else None,
        )
        return json.loads(data), headers.get("ETag")

    def binary(self, path, limit=8 << 20):
        return self._http("GET", self.base + path, auth=True, limit=limit)[0]

    def asset(self, method, lease, *, data=None, limit=32 << 20):
        url = urljoin(self.base + "/", lease)
        source = origin(url)
        if source != self.base and source not in self.asset_origins:
            raise Rejected("Library storage origin not approved")
        return self._http(method, url, data=data, limit=limit)[0]

    def snapshot(self):
        project, project_etag = self.json("GET", self.project)
        thread, thread_etag = self.json("GET", self.thread)
        scene, scene_etag = self.json("GET", self.project + "/scene-objects")
        if not re.fullmatch(r'"[0-9]+"', project_etag or "") or not project_etag == thread_etag == scene_etag:
            raise Rejected("No consistent project revision; rerun the read")
        # Current API has one scene per project, not a separately addressable scene record.
        if (project.get("id") != self.project_id or thread["pin"]["id"] != self.thread_id
                or any(row["project_id"] != self.project_id for row in scene)):
            raise Rejected("Camera Path record identity mismatch")
        return project, thread, scene, project_etag

    def upload_glb(self, payload):
        created, _ = self.json("POST", "/api/v1/library/uploads", {
            "name": "Comment proposal model", "format": "glb", "size_bytes": len(payload),
        })
        aid, fid = map(identifier, (created["id"], created["primary_file_id"]))
        # Local dev storage requires the same credential, but only on the exact
        # newly reserved content route. Never send it to a presigned URL.
        local = self.base + f"/api/v1/library/{aid}/content"
        if urljoin(self.base + "/", created["upload_url"]) != local:
            raise Rejected("Fixture upload did not return the exact local content URL")
        self._http("PUT", local, auth=True, data=payload,
                   headers={"Content-Type": "application/octet-stream"}, limit=1 << 20)
        path = f"/api/v1/library/{aid}"
        self.json("POST", path + "/complete")
        saved, _ = self.json("GET", path)
        exact = next((f for f in saved["files"] if f["id"] == fid), None)
        if (saved["id"] != aid or saved["status"] != "ready" or saved["primary_file_id"] != fid
                or not exact or exact["format"] != "glb" or exact["size_bytes"] != len(payload)
                or self.asset("GET", exact["download_url"]) != payload):
            raise Rejected("Library round-trip did not verify the new dependency")
        return {"asset_id": aid, "file_id": fid}