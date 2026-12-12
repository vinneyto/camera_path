import time
from urllib.parse import parse_qs, urlsplit

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa

from camera_path.services.authentik_oidc import AuthentikOIDC, AuthentikSignInError, PendingSignIn


@pytest.fixture(scope="module")
def key():
    return rsa.generate_private_key(public_exponent=65537, key_size=2048)


@pytest.fixture
def oidc():
    return AuthentikOIDC(
        issuer="https://auth.example.test/application/o/camera-path/",
        client_id="camera-path-client",
        client_secret="fake-secret",
        redirect_uri="https://scene.example.test/auth/callback",
        subject="associated-editor-subject",
    )


def sign(key, oidc, flow, **overrides):
    now = int(time.time())
    return jwt.encode(
        {
            "iss": oidc.issuer,
            "aud": oidc.client_id,
            "sub": oidc.subject,
            "iat": now,
            "exp": now + 60,
            "nonce": flow.nonce,
        }
        | overrides,
        key,
        algorithm="RS256",
        headers={"kid": "test-key"},
    )


def jwks(key):
    return {
        "keys": [
            jwt.algorithms.RSAAlgorithm.to_jwk(key.public_key(), as_dict=True)
            | {"kid": "test-key", "use": "sig", "alg": "RS256"}
        ]
    }


def test_uses_exact_callback_and_fresh_pkce_state_and_nonce(oidc):
    a, b = PendingSignIn.create(100), PendingSignIn.create(100)
    assert (a.state, a.nonce, a.verifier) != (b.state, b.nonce, b.verifier)
    url = urlsplit(oidc.authorize_url(a))
    assert url.path == "/application/o/authorize/"
    assert parse_qs(url.query) == {
        "client_id": [oidc.client_id],
        "redirect_uri": [oidc.redirect_uri],
        "response_type": ["code"],
        "scope": ["openid"],
        "state": [a.state],
        "nonce": [a.nonce],
        "code_challenge": [a.code_challenge],
        "code_challenge_method": ["S256"],
    }
    assert a.verifier not in url.query and oidc.client_secret not in url.query
    assert a.verifier not in repr(a) and oidc.client_secret not in repr(oidc)


async def test_exchanges_code_and_validates_actual_signature(oidc, key):
    flow = PendingSignIn.create(100)
    paths = []

    def reply(request):
        paths.append(request.url.path)
        assert request.url.host == "auth.example.test"
        if request.method == "POST":
            assert request.headers["Authorization"].startswith("Basic ")
            assert parse_qs(request.content.decode()) == {
                "code": ["one-use-code"],
                "grant_type": ["authorization_code"],
                "redirect_uri": [oidc.redirect_uri],
                "code_verifier": [flow.verifier],
            }
            return httpx.Response(200, json={"id_token": sign(key, oidc, flow)})
        assert "Authorization" not in request.headers
        return httpx.Response(200, json=jwks(key))

    async with httpx.AsyncClient(transport=httpx.MockTransport(reply)) as client:
        assert (
            await oidc.exchange(
                client,
                flow=flow,
                state=flow.state,
                code="one-use-code",
                now=101,
                issuer=oidc.issuer,
            )
            == oidc.subject
        )
    assert paths == ["/application/o/token/", "/application/o/camera-path/jwks/"]


@pytest.mark.parametrize(
    "override",
    [
        {"state": "x" * 43},
        {"state": ""},
        {"now": 400},
        {"issuer": "https://bad.example.test/"},
    ],
)
async def test_invalid_or_expired_flow_never_contacts_provider(oidc, override):
    flow = PendingSignIn.create(100)

    def no_network(request):
        pytest.fail("Unauthenticated state must not reach token exchange")

    async with httpx.AsyncClient(transport=httpx.MockTransport(no_network)) as client:
        with pytest.raises(AuthentikSignInError):
            args = {"state": flow.state, "code": "one-use-code", "now": 101} | override
            await oidc.exchange(client, flow=flow, **args)


@pytest.mark.parametrize("status", [302, 400, 503])
async def test_failed_or_redirected_token_exchange_fails_closed(oidc, status):
    flow = PendingSignIn.create(100)
    calls = []

    def reply(request):
        calls.append(request.url.host)
        return httpx.Response(
            status,
            headers={"Location": "https://elsewhere.test/"},
            json={"error_description": "should-not-be-logged"},
        )

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(reply), follow_redirects=True
    ) as client:
        with pytest.raises(AuthentikSignInError) as err:
            await oidc.exchange(client, flow=flow, state=flow.state, code="one-use-code", now=101)
    assert calls == ["auth.example.test"] and "should-not-be-logged" not in str(err.value)


@pytest.mark.parametrize(
    "override",
    [
        {"sub": "other-user"},
        {"iss": "https://wrong.test/"},
        {"aud": "other-service"},
        {"aud": ["camera-path-client", "other-service"]},
        {"azp": "other-service"},
        {"nonce": "wrong"},
        {"nonce": "🛑"},
        {"exp": 1},
    ],
)
def test_invalid_identity_is_rejected_even_with_a_valid_signature(oidc, key, override):
    flow = PendingSignIn.create(100)
    token = sign(key, oidc, flow, **override)
    with pytest.raises(AuthentikSignInError):
        oidc.verified_subject(token, jwks(key), flow)


def test_invalid_signature_is_rejected(oidc, key):
    flow = PendingSignIn.create(100)
    other = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    token = sign(other, oidc, flow)
    with pytest.raises(AuthentikSignInError):
        oidc.verified_subject(token, jwks(key), flow)
