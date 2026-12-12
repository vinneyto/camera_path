"""Bind the Authentik authorization proof to the existing Camera Path editor."""

import hmac
import re
import secrets
from collections import OrderedDict
from dataclasses import dataclass, field
from urllib.parse import unquote, urlsplit

import httpx
from fastapi import HTTPException

from camera_path.services.auth import AuthService
from camera_path.services.authentik_oidc import AuthentikOIDC, AuthentikSignInError, PendingSignIn

BINDING_COOKIE = "__Host-camera-path-oidc"
MAX_PENDING = 256
OPAQUE = re.compile(r"[A-Za-z0-9_-]{43}")


def return_path(value: str) -> str:
    if (
        not value.startswith("/")
        or value.startswith("//")
        or any(ord(char) < 33 or ord(char) > 126 for char in value)
    ):
        raise HTTPException(400, "Invalid sign-in return path")
    url = urlsplit(value)
    path = unquote(url.path)
    if (
        url.netloc
        or url.fragment
        or not path.startswith("/")
        or path.startswith("//")
        or "\\" in path
        or "/../" in path
        or "/./" in path
        or path.endswith(("/..", "/."))
        or path == "/api"
        or path.startswith("/api/")
        or any(ord(char) < 32 or ord(char) == 127 for char in path)
    ):
        raise HTTPException(400, "Invalid sign-in return path")
    return value


@dataclass(frozen=True)
class EditorSignIn:
    flow: PendingSignIn
    binding_digest: str = field(repr=False)
    version: str
    return_path: str


class AuthentikEditor:
    def __init__(self, auth: AuthService):
        self.auth = auth
        self.provider = AuthentikOIDC.from_settings(auth.settings)
        self.editor = auth.settings.auth_authentik_editor
        # One process owns the short-lived flows. Restart or misrouting to a second
        # process invalidates them safely; deploy the API with one worker in this mode.
        self.pending: OrderedDict[str, EditorSignIn] = OrderedDict()

    async def start(self, path: str, source: str) -> dict:
        path = return_path(path)
        await self.auth.throttle("authentik-start", source)
        async with self.auth.repository.sessions() as session:
            editor = await self.auth.repository.editor(session)
            if editor is None or editor.username != self.editor:
                raise HTTPException(503, "Editor sign-in is unavailable")
        flow = PendingSignIn.create(self.auth.now())
        binding = secrets.token_urlsafe(32)
        self.pending[flow.state] = EditorSignIn(
            flow, self.auth.digest(binding), editor.credential_version, path
        )
        while len(self.pending) > MAX_PENDING:
            self.pending.popitem(last=False)
        return {"authorize_url": self.provider.authorize_url(flow), "browser_binding": binding}

    async def complete(self, *, code: str, state: str, binding: str, issuer: str | None) -> dict:
        if not OPAQUE.fullmatch(state) or not OPAQUE.fullmatch(binding):
            raise self.auth.unauthorized()
        pending = self.pending.get(state)
        if pending is None or not hmac.compare_digest(
            self.auth.digest(binding), pending.binding_digest
        ):
            raise self.auth.unauthorized()
        # No await between binding verification and removal: concurrent callbacks cannot both win.
        self.pending.pop(state)
        try:
            async with httpx.AsyncClient(trust_env=False) as client:
                subject = await self.provider.exchange(
                    client,
                    flow=pending.flow,
                    state=state,
                    code=code,
                    now=self.auth.now(),
                    issuer=issuer,
                )
        except AuthentikSignInError:
            raise self.auth.unauthorized() from None
        if subject != self.provider.subject or self.auth.now() >= pending.flow.expires_at:
            raise self.auth.unauthorized()
        async with self.auth.repository.sessions.begin() as session:
            await self.auth.repository.lock_editor(session)
            editor = await self.auth.repository.editor(session)
            if (
                editor is None
                or editor.username != self.editor
                or editor.credential_version != pending.version
            ):
                raise self.auth.unauthorized()
            await self.auth.repository.prune_sessions(session, self.auth.now())
            return {**self.auth.issue_token(session, editor), "return_path": pending.return_path}
