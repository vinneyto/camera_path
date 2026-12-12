"""Server-side protocol for a confidential Authentik OIDC client.

The caller must store and atomically consume the pending flow, bound to the browser
that started it. This module verifies the IdP proof; it does not issue app sessions.
"""

import base64
import hashlib
import hmac
import re
import secrets
from dataclasses import dataclass, field
from typing import TYPE_CHECKING
from urllib.parse import urlencode, urlsplit

import httpx
import jwt

FLOW_TTL_SECONDS = 300
CALLBACK_PATH = "/api/v1/auth/authentik/callback"

if TYPE_CHECKING:
    from camera_path.config import Settings


class AuthentikSignInError(Exception):
    """The provider response or pending sign-in could not be verified."""


@dataclass(frozen=True)
class PendingSignIn:
    state: str
    nonce: str
    verifier: str = field(repr=False)
    expires_at: int

    @classmethod
    def create(cls, now: int) -> "PendingSignIn":
        return cls(
            secrets.token_urlsafe(32),
            secrets.token_urlsafe(32),
            secrets.token_urlsafe(48),
            now + FLOW_TTL_SECONDS,
        )

    @property
    def code_challenge(self) -> str:
        value = hashlib.sha256(self.verifier.encode("ascii")).digest()
        return base64.urlsafe_b64encode(value).decode("ascii").rstrip("=")


@dataclass(frozen=True)
class AuthentikOIDC:
    issuer: str
    client_id: str
    client_secret: str = field(repr=False)
    redirect_uri: str
    subject: str

    @classmethod
    def from_settings(cls, settings: "Settings") -> "AuthentikOIDC":
        provider = cls(
            settings.auth_authentik_issuer,
            settings.auth_authentik_client_id,
            settings.auth_authentik_client_secret.get_secret_value(),
            settings.auth_authentik_redirect_uri,
            settings.auth_authentik_subject,
        )
        if urlsplit(provider.redirect_uri).path != CALLBACK_PATH:
            raise ValueError("An exact Camera Path callback route is required")
        return provider

    def __post_init__(self) -> None:
        issuer = urlsplit(self.issuer)
        callback = urlsplit(self.redirect_uri)
        if (
            issuer.scheme != "https"
            or not issuer.hostname
            or issuer.username is not None
            or issuer.password is not None
            or issuer.query
            or issuer.fragment
            or not re.fullmatch(r"/application/o/[a-z0-9_-]+/", issuer.path)
        ):
            raise ValueError("An exact HTTPS Authentik application issuer is required")
        if (
            callback.scheme != "https"
            or not callback.hostname
            or callback.username is not None
            or callback.password is not None
            or callback.query
            or callback.fragment
            or not callback.path
        ):
            raise ValueError("An exact HTTPS sign-in callback is required")
        if not (self.client_id and self.client_secret and self.subject):
            raise ValueError("The OIDC client credentials and allowed subject are required")

    @property
    def oauth_base(self) -> str:
        return self.issuer.rsplit("/", 2)[0] + "/"

    def authorize_url(self, flow: PendingSignIn) -> str:
        query = urlencode(
            {
                "client_id": self.client_id,
                "redirect_uri": self.redirect_uri,
                "response_type": "code",
                "scope": "openid",
                "state": flow.state,
                "nonce": flow.nonce,
                "code_challenge": flow.code_challenge,
                "code_challenge_method": "S256",
            }
        )
        return self.oauth_base + "authorize/?" + query

    def verified_subject(self, token: str, keys: dict, flow: PendingSignIn) -> str:
        try:
            header = jwt.get_unverified_header(token)
            if header.get("alg") != "RS256" or not isinstance(header.get("kid"), str):
                raise AuthentikSignInError("Unrecognized ID token key or algorithm")
            matching_keys = [
                k
                for k in keys["keys"]
                if k.get("kid") == header["kid"]
                and k.get("kty") == "RSA"
                and k.get("use") in (None, "sig")
                and k.get("alg") in (None, "RS256")
            ]
            if len(matching_keys) != 1:
                raise AuthentikSignInError("Unrecognized ID token key or algorithm")
            key = jwt.PyJWK.from_dict(matching_keys[0], algorithm="RS256").key
            claims = jwt.decode(
                token,
                key,
                algorithms=["RS256"],
                issuer=self.issuer,
                audience=self.client_id,
                options={
                    "require": ["iss", "aud", "sub", "iat", "exp", "nonce"],
                    "enforce_minimum_key_length": True,
                },
            )
            if (
                claims["aud"] not in (self.client_id, [self.client_id])
                or claims.get("azp", self.client_id) != self.client_id
                or not isinstance(claims["nonce"], str)
                or not claims["nonce"].isascii()
                or not hmac.compare_digest(claims["nonce"], flow.nonce)
                or claims["sub"] != self.subject
            ):
                raise AuthentikSignInError("The ID token is not authorized for this sign-in")
            return self.subject
        except (jwt.PyJWTError, TypeError, ValueError, KeyError, AttributeError):
            raise AuthentikSignInError("Invalid identity proof") from None

    async def exchange(
        self,
        client: httpx.AsyncClient,
        *,
        flow: PendingSignIn,
        state: str,
        code: str,
        now: int,
        issuer: str | None = None,
    ) -> str:
        if (
            not re.fullmatch(r"[A-Za-z0-9_-]{43}", state)
            or not hmac.compare_digest(state, flow.state)
            or now >= flow.expires_at
            or (issuer is not None and issuer != self.issuer)
            or not 1 <= len(code) <= 2048
        ):
            raise AuthentikSignInError("Invalid or expired sign-in flow")
        try:
            response = await client.post(
                self.oauth_base + "token/",
                auth=(self.client_id, self.client_secret),
                data={
                    "code": code,
                    "grant_type": "authorization_code",
                    "redirect_uri": self.redirect_uri,
                    "code_verifier": flow.verifier,
                },
                follow_redirects=False,
                timeout=6,
            )
            response.raise_for_status()
            token = response.json()["id_token"]
            if not isinstance(token, str) or not 1 <= len(token) <= 16384:
                raise AuthentikSignInError("The provider returned no valid ID token")
            jwks = await client.get(self.issuer + "jwks/", follow_redirects=False, timeout=6)
            jwks.raise_for_status()
            return self.verified_subject(token, jwks.json(), flow)
        except (httpx.HTTPError, ValueError, KeyError, TypeError):
            # Never include tokens, credentials or provider response bodies in errors.
            raise AuthentikSignInError("Authentik sign-in could not be verified") from None
