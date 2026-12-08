import json
import os
import re
import secrets
import select
import subprocess
import time

import pytest
from conftest import ROOT, Backend
from test_chat_assets import PNG

AUTH = "/api/v1/auth"
TELEGRAM = f"{AUTH}/telegram"
WEBHOOK_SECRET = "synthetic_webhook_secret_for_local_test"
USER_ID = 2**42 + 1
CHAT_ID = 2**42 + 5

# Exercise the real HTTP service and database. Only the outbound Bot API is replaced.
TELEGRAM_SERVER = """
import json
import sys
from pathlib import Path

import uvicorn

from camera_path.services.telegram_bot import TelegramBot

async def post(self, method, payload):
    assert method == "getChat"
    return {"type": "private", "id": int(payload["chat_id"])}

async def send_message(self, chat_id, message):
    with Path("telegram.jsonl").open("a") as inbox:
        inbox.write(json.dumps([chat_id, message]) + "\\n")

TelegramBot._post = post
TelegramBot.send_message = send_message
uvicorn.run("camera_path.api:app", host="127.0.0.1", port=int(sys.argv[1]))
"""


@pytest.fixture
def telegram_backend(tmp_path, request):
    backend = Backend(tmp_path)
    backend.command = [
        str(ROOT / "backend/.venv/bin/python"),
        "-c",
        TELEGRAM_SERVER,
        str(backend.port),
    ]
    backend.env.update(
        CAMERA_PATH_AUTH_TELEGRAM_BOT_USERNAME="CameraPathTestBot",
        CAMERA_PATH_AUTH_TELEGRAM_BOT_TOKEN="123456:synthetic_token_used_for_testing",
        CAMERA_PATH_AUTH_TELEGRAM_WEBHOOK_SECRET=WEBHOOK_SECRET,
        CAMERA_PATH_CLI_WEB_URL="https://frontend.example.test",
    )
    fresh = getattr(request, "param", False)
    if fresh:
        backend.env.update(
            CAMERA_PATH_ENVIRONMENT="production", CAMERA_PATH_AUTH_SECOND_FACTOR="telegram"
        )
    if fresh == "browser-setup":
        backend.editor_command += ["--telegram-user-id", str(USER_ID)]
    try:
        backend.setup(bootstrap_editor=fresh)
        yield backend
    finally:
        backend.close()


def start_chat(
    backend,
    token,
    *,
    chat_type="private",
    secret=WEBHOOK_SECRET,
    status=204,
    user_id=USER_ID,
    chat_id=CHAT_ID,
):
    backend.request(
        "POST",
        f"{TELEGRAM}/webhook",
        status,
        auth=False,
        headers={"X-Telegram-Bot-Api-Secret-Token": secret},
        json={
            "message": {
                "from": {"id": user_id, "is_bot": False, "username": "example_user"},
                "chat": {"id": chat_id, "type": chat_type},
                "text": f"/start {token}",
            }
        },
    )


def telegram_code(backend, *, expected_chat_id=CHAT_ID, purpose=None, digits=6):
    lines = (backend.directory / "telegram.jsonl").read_text().splitlines()
    chat_id, message = json.loads(lines[-1])
    assert chat_id == str(expected_chat_id)
    if purpose:
        assert f"{purpose} code" in message
    return re.search(rf"\b\d{{{digits}}}\b", message)[0]


def enroll_from_host(backend, deliver_start=start_chat):
    with subprocess.Popen(
        [str(ROOT / "backend/.venv/bin/telegram-auth"), "enroll"],
        cwd=backend.directory,
        env=backend.env,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=backend.log,
        text=True,
        start_new_session=True,
    ) as command:
        try:
            readable, _, _ = select.select([command.stdout], [], [], 10)
            assert readable, "No CLI enrollment prompt"
            assert "Open this private link" in command.stdout.readline()
            link = command.stdout.readline().strip()
            token = link.split("?start=", 1)[1]
            deliver_start(backend, token)
            command.communicate(input=f"{telegram_code(backend)}\n", timeout=10)
            assert command.returncode == 0
        finally:
            if command.poll() is None:
                command.kill()


def telegram_sign_in(backend, *, expected_chat_id=CHAT_ID):
    challenge = password_challenge(backend)
    assert challenge["delivery_channel"] == "telegram" and "access_token" not in challenge
    proof = {
        "challenge_id": challenge["challenge_id"],
        "code": telegram_code(backend, expected_chat_id=expected_chat_id),
    }
    backend.token = backend.request("POST", f"{AUTH}/verify", json=proof).json()["access_token"]
    return proof


def password_challenge(backend, *, endpoint=f"{AUTH}/login", auth=False, expected=200):
    data = {"password": backend.password}
    if endpoint == f"{AUTH}/login":
        data["username"] = backend.email
    return backend.request("POST", endpoint, expected, json=data, auth=auth).json()


def test_link_and_unlink_in_email_mode(telegram_backend):
    b = telegram_backend
    b.login()
    assert b.request("GET", TELEGRAM).json() == {
        "available": True,
        "can_unlink": True,
        "identity": None,
    }
    challenge = password_challenge(b, endpoint=f"{TELEGRAM}/challenge", auth=True)
    assert challenge["delivery_channel"] == "email"
    proof = {"challenge_id": challenge["challenge_id"], "code": b.mail.code(b.email)}
    b.request("POST", f"{AUTH}/verify", 401, json=proof, auth=False)
    b.request("POST", f"{AUTH}/resend", 401, json={"challenge_id": proof["challenge_id"]})
    link = b.request("POST", f"{TELEGRAM}/link", json=proof).json()
    b.request("POST", f"{TELEGRAM}/link", 400, json=proof)
    assert link["url"].endswith(f"?start={link['token']}")
    start_chat(b, link["token"], secret="incorrect", status=403)
    start_chat(b, link["token"], chat_type="group")
    assert not (b.directory / "telegram.jsonl").exists()
    start_chat(b, link["token"])
    start_chat(b, link["token"])
    assert len((b.directory / "telegram.jsonl").read_text().splitlines()) == 1
    code = telegram_code(b)
    b.request("POST", f"{TELEGRAM}/confirm", 400, json={"token": link["token"], "code": "00000x"})

    # Even an editor session for the same account cannot complete somebody else's enrollment.
    original_session = b.token
    b.login()
    request = {"token": link["token"], "code": code}
    b.request("POST", f"{TELEGRAM}/confirm", 400, json=request)
    b.token = original_session
    identity = b.request("POST", f"{TELEGRAM}/confirm", json=request).json()
    assert identity["external_user_id"] == str(USER_ID)
    assert identity["username"] == "example_user"
    assert "private_chat_id" not in identity
    b.request("POST", f"{TELEGRAM}/confirm", 400, json=request)
    assert b.request("GET", TELEGRAM).json()["identity"] == identity

    challenge = password_challenge(b, endpoint=f"{TELEGRAM}/challenge", auth=True)
    b.request(
        "POST",
        f"{TELEGRAM}/unlink",
        204,
        json={"challenge_id": challenge["challenge_id"], "code": b.mail.code(b.email)},
    )
    assert b.request("GET", TELEGRAM).json()["identity"] is None


def test_production_telegram_login_after_host_recovery(telegram_backend):
    b = telegram_backend
    old_session = b.login()
    b.stop()
    b.env.update(CAMERA_PATH_ENVIRONMENT="production", CAMERA_PATH_AUTH_SECOND_FACTOR="telegram")
    b.start()
    b.request("GET", f"{AUTH}/session", 401)
    password_challenge(b, expected=503)

    enroll_from_host(b)
    b.token = None
    proof = telegram_sign_in(b)
    b.request("POST", f"{AUTH}/verify", 401, json=proof, auth=False)
    assert b.request("GET", TELEGRAM).json()["can_unlink"] is False
    b.request("POST", f"{TELEGRAM}/unlink", 409, json=proof)

    pending = password_challenge(b)
    old_code = telegram_code(b)
    change = password_challenge(b, endpoint=f"{TELEGRAM}/challenge", auth=True)
    link = b.request(
        "POST",
        f"{TELEGRAM}/link",
        json={"challenge_id": change["challenge_id"], "code": telegram_code(b)},
    ).json()
    start_chat(b, link["token"], user_id=USER_ID + 1, chat_id=CHAT_ID + 1)
    identity = b.request(
        "POST",
        f"{TELEGRAM}/confirm",
        json={"token": link["token"], "code": telegram_code(b, expected_chat_id=CHAT_ID + 1)},
    ).json()
    assert identity["external_user_id"] == str(USER_ID + 1)
    b.request(
        "POST",
        f"{AUTH}/verify",
        401,
        auth=False,
        json={"challenge_id": pending["challenge_id"], "code": old_code},
    )
    b.request("GET", f"{AUTH}/session", 401, headers={"Authorization": f"Bearer {old_session}"})


def request_password_reset(backend, username):
    response = backend.request(
        "POST",
        f"{AUTH}/password-reset/request",
        202,
        json={"username": username, "current_password": backend.password},
        auth=False,
    )
    assert response.headers["cache-control"] == "no-store"
    assert response.json().keys() == {"challenge_id"}
    return response.json()["challenge_id"]


def reset_password(backend, *, expected_chat_id=CHAT_ID):
    inbox = backend.directory / "telegram.jsonl"
    previous = len(inbox.read_text().splitlines()) if inbox.exists() else 0
    challenge_id = request_password_reset(backend, backend.email)
    deadline = time.monotonic() + 5
    while not inbox.exists() or len(inbox.read_text().splitlines()) <= previous:
        assert time.monotonic() < deadline, "No Telegram password reset message arrived"
        time.sleep(0.02)
    password = secrets.token_urlsafe(24)
    code = telegram_code(
        backend, expected_chat_id=expected_chat_id, purpose="password change", digits=8
    )
    backend.complete_password_reset(
        {
            "challenge_id": challenge_id,
            "code": code,
            "current_password": backend.password,
            "new_password": password,
        }
    )
    backend.password = password


@pytest.mark.parametrize("telegram_backend", ["browser-setup"], indirect=True)
def test_bootstrap_completes_password_and_telegram_in_browser(telegram_backend):
    b = telegram_backend
    output = b.setup_instructions
    assert "https://frontend.example.test/password-recovery" in output
    assert "https://t.me/CameraPathTestBot" in output and str(USER_ID) not in output
    password_challenge(b, expected=401)
    assert not (b.directory / "telegram.jsonl").exists()

    reset_password(b, expected_chat_id=USER_ID)
    telegram_sign_in(b, expected_chat_id=USER_ID)
    identity = b.request("GET", TELEGRAM).json()["identity"]
    assert identity["external_user_id"] == str(USER_ID)
    assert identity["verified_at"] > 0

    resume = subprocess.run(
        [*b.editor_command, "--bootstrap"],
        cwd=b.directory,
        env=b.env,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=10,
    )
    assert resume.returncode == 1 and "An editor already exists" in resume.stderr
    assert b.request("GET", TELEGRAM).json()["identity"] == identity


@pytest.mark.parametrize("telegram_backend", [True], indirect=True)
def test_first_password_and_credential_revocation_with_telegram(telegram_backend):
    b = telegram_backend
    assert "Change it within 24 hours" in b.setup_instructions
    password_challenge(b, expected=401)
    denied = request_password_reset(b, b.email)
    request_password_reset(b, "unknown@example.test")
    b.request(
        "POST",
        f"{AUTH}/password-reset/request",
        422,
        json={"username": b.email, "current_password": b.password, "chat_id": CHAT_ID},
    )
    b.request(
        "POST",
        f"{AUTH}/password-reset/complete",
        400,
        json={
            "challenge_id": denied,
            "code": "00000000",
            "current_password": b.password,
            "new_password": "different fixture password",
        },
    )
    assert not (b.directory / "telegram.jsonl").exists()
    enroll_from_host(b)

    reset_password(b)
    telegram_sign_in(b)
    old_session, old_password = b.token, b.password
    identity = b.request("GET", TELEGRAM).json()["identity"]
    assert identity["external_user_id"] == str(USER_ID)
    bootstrap = subprocess.run(
        [*b.editor_command, "--bootstrap"],
        cwd=b.directory,
        env=b.env,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=10,
    )
    assert bootstrap.returncode == 1 and "An editor already exists" in bootstrap.stderr

    device = b.request("POST", f"{AUTH}/cli/device").json()
    b.request(
        "POST",
        f"{AUTH}/cli/decision",
        204,
        json={"user_code": device["user_code"], "approve": True},
    )
    worker = b.request(
        "POST", f"{AUTH}/cli/token", json={"device_code": device["device_code"]}
    ).json()["access_token"]
    api_key = b.request(
        "POST", f"{AUTH}/api-keys", 201, json={"role": "worker", "name": "Worker test"}
    ).json()["api_key"]
    pending = password_challenge(b)
    pending_code = telegram_code(b)

    reset_password(b)
    b.request("GET", f"{AUTH}/session", 401, headers={"Authorization": f"Bearer {old_session}"})
    b.request(
        "POST",
        f"{AUTH}/verify",
        401,
        json={"challenge_id": pending["challenge_id"], "code": pending_code},
    )
    b.request("POST", f"{AUTH}/login", 401, json={"username": b.email, "password": old_password})
    for token in (worker, api_key):
        b.request(
            "POST",
            "/api/v1/inference/jobs/00000000-0000-0000-0000-000000000000/claim",
            401,
            headers={"Authorization": f"Bearer {token}"},
        )
    telegram_sign_in(b)
    assert b.request("GET", TELEGRAM).json()["identity"] == identity
    assert b.request("GET", f"{AUTH}/api-keys").json() == []


@pytest.mark.parametrize("telegram_backend", ["browser-setup"], indirect=True)
def test_delete_recreate_revokes_auth_and_preserves_content(telegram_backend):
    b = telegram_backend
    original_temporary = b.password
    reset_password(b, expected_chat_id=USER_ID)
    original_password = b.password
    telegram_sign_in(b, expected_chat_id=USER_ID)
    original_session = b.token
    project = b.project()
    anchor = project.anchor("Keep")
    pending = b.request(
        "POST",
        "/api/v1/library/uploads",
        201,
        json={"name": "Keep", "format": "png", "size_bytes": len(PNG)},
    ).json()
    b.request("PUT", pending["upload_url"], 204, content=PNG)
    asset = b.request("POST", f"/api/v1/library/{pending['id']}/complete").json()
    key = b.request(
        "POST", f"{AUTH}/api-keys", 201, json={"role": "worker", "name": "Worker test"}
    ).json()["api_key"]
    device = b.request("POST", f"{AUTH}/cli/device").json()
    b.request(
        "POST",
        f"{AUTH}/cli/decision",
        204,
        json={"user_code": device["user_code"], "approve": True},
    )
    worker = b.request(
        "POST", f"{AUTH}/cli/token", json={"device_code": device["device_code"]}
    ).json()
    unused = b.request("POST", f"{AUTH}/cli/device").json()
    challenge = password_challenge(b)
    code = telegram_code(b, expected_chat_id=USER_ID)

    delete_editor = str(ROOT / "backend/.venv/bin/editor-delete")
    cancelled = subprocess.run(
        [delete_editor, b.email],
        cwd=b.directory,
        env=b.env,
        input="wrong email\n",
        text=True,
        capture_output=True,
        timeout=10,
    )
    assert cancelled.returncode == 1
    b.request("GET", f"{AUTH}/session")
    b.request("GET", "/api/v1/projects", auth=False)
    subprocess.run(
        [delete_editor, b.email, "--yes"],
        cwd=b.directory,
        env=b.env,
        capture_output=True,
        check=True,
        timeout=10,
    )
    b.request("GET", f"{AUTH}/session", 401)
    assert project.get("/anchors").json()[0]["id"] == anchor["id"]
    assert b.request("GET", asset["download_url"], auth=False).content == PNG

    direct = subprocess.run(
        [b.editor_command[0], b.email],
        cwd=b.directory,
        env=b.env,
        input=f"{original_password}\n{original_password}\n",
        text=True,
        capture_output=True,
        timeout=10,
        start_new_session=True,
    )
    assert direct.returncode == 1 and "requires a temporary password" in direct.stderr
    b.issue_temporary_editor()
    assert b.password not in (original_temporary, original_password)
    b.request(
        "POST", f"{AUTH}/login", 401, json={"username": b.email, "password": original_password}
    )
    password_challenge(b, expected=401)
    b.request(
        "GET", f"{AUTH}/session", 401, headers={"Authorization": f"Bearer {original_session}"}
    )
    b.request(
        "POST",
        f"{AUTH}/verify",
        401,
        json={"challenge_id": challenge["challenge_id"], "code": code},
    )
    b.request("POST", f"{AUTH}/cli/token", 400, json={"device_code": unused["device_code"]})
    for token in (worker["access_token"], key):
        b.request(
            "POST",
            "/api/v1/inference/jobs/00000000-0000-0000-0000-000000000000/claim",
            401,
            headers={"Authorization": f"Bearer {token}"},
        )
    reset_password(b, expected_chat_id=USER_ID)
    telegram_sign_in(b, expected_chat_id=USER_ID)
    assert b.request("GET", f"{AUTH}/api-keys").json() == []
    assert b.request("GET", TELEGRAM).json()["identity"]["external_user_id"] == str(USER_ID)


@pytest.mark.skipif(not os.environ.get("CP_TEST_AUTH_PROXY"), reason="requires frontend npm ci")
@pytest.mark.parametrize("telegram_backend", ["browser-setup"], indirect=True)
def test_password_setup_through_next_proxy(telegram_backend):
    b = telegram_backend
    subprocess.run(
        [
            "node",
            "node_modules/vitest/vitest.mjs",
            "run",
            "apps/host/src/server/password-reset.integration.test.ts",
        ],
        cwd=ROOT / "frontend",
        env={
            **b.env,
            "CP_TEST_PROXY_BACKEND": b.url,
            "CP_TEST_PROXY_EMAIL": b.email,
            "CP_TEST_PROXY_TEMPORARY_PASSWORD": b.password,
            "CP_TEST_PROXY_MAILBOX": str(b.directory / "telegram.jsonl"),
        },
        check=True,
        timeout=40,
    )
