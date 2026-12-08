import json
import re
import subprocess

import pytest
from conftest import ROOT, Backend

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

async def send_message(self, chat_id, message):
    with Path("telegram.jsonl").open("a") as inbox:
        inbox.write(json.dumps([chat_id, message]) + "\\n")

TelegramBot.send_message = send_message
uvicorn.run("camera_path.api:app", host="127.0.0.1", port=int(sys.argv[1]))
"""


@pytest.fixture
def telegram_backend(tmp_path):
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
    )
    try:
        backend.setup()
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


def telegram_code(backend, *, expected_chat_id=CHAT_ID):
    lines = (backend.directory / "telegram.jsonl").read_text().splitlines()
    chat_id, message = json.loads(lines[-1])
    assert chat_id == str(expected_chat_id)
    return re.search(r"\b\d{6}\b", message)[0]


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

    # Exercise the host-admin recovery service used by the interactive command.
    # The raw enrollment token is test input scoped to this isolated database.
    script = """
import asyncio
import sys
from camera_path.api import create_app

async def main():
    app = create_app()
    try:
        enrollment = app.state.telegram_enrollment
        if len(sys.argv) == 1:
            print(await enrollment.begin_recovery())
        else:
            await enrollment.complete(sys.argv[1], sys.argv[2], None)
    finally:
        await app.state.project_repository.close()

asyncio.run(main())
"""
    command = [str(ROOT / "backend/.venv/bin/python"), "-c", script]
    token = subprocess.check_output(
        command, cwd=b.directory, env=b.env, text=True, stderr=b.log, timeout=10
    ).strip()
    start_chat(b, token)
    subprocess.run(
        [*command, token, telegram_code(b)],
        cwd=b.directory,
        env=b.env,
        stdout=b.log,
        stderr=b.log,
        timeout=10,
        check=True,
    )
    b.token = None
    challenge = password_challenge(b)
    assert challenge["delivery_channel"] == "telegram"
    assert "access_token" not in challenge
    proof = {"challenge_id": challenge["challenge_id"], "code": telegram_code(b)}
    b.token = b.request("POST", f"{AUTH}/verify", json=proof).json()["access_token"]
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
