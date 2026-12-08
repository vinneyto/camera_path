import json
import subprocess
import threading
from contextlib import ExitStack, contextmanager, suppress
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from conftest import ROOT, Backend
from test_telegram_auth import (
    AUTH,
    CHAT_ID,
    TELEGRAM,
    USER_ID,
    WEBHOOK_SECRET,
    enroll_from_host,
    password_challenge,
    reset_password,
    telegram_sign_in,
)

# Route only Telegram requests to the loopback test peer, keeping real HTTP and cancellation.
FAKE_TELEGRAM_TRANSPORT = """
import os
import httpx

handle_request = httpx.AsyncHTTPTransport.handle_async_request

async def local_request(self, request):
    assert request.url.host == "api.telegram.org"
    local = httpx.URL(os.environ["CP_TEST_TELEGRAM_API"])
    request.url = local.copy_with(raw_path=request.url.raw_path)
    request.headers["Host"] = local.netloc.decode()
    return await handle_request(self, request)

httpx.AsyncHTTPTransport.handle_async_request = local_request
"""


class TelegramApiHandler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        method = self.path.rsplit("/", 1)[1]
        status, result = self.server.handle(method, payload)
        body = json.dumps(result).encode()
        with suppress(BrokenPipeError, ConnectionResetError):
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)


class FakeTelegramApi(ThreadingHTTPServer):
    def __init__(self, inbox):
        super().__init__(("127.0.0.1", 0), TelegramApiHandler)
        self.inbox = inbox
        self.changed = threading.Condition()
        self.offsets = []
        self.updates = []
        self.delivered = 0
        self.reject_delivery = True
        self.thread = threading.Thread(target=self.serve_forever, daemon=True)
        self.thread.start()

    def handle(self, method, payload):
        if method == "getWebhookInfo":
            return 200, {"ok": True, "result": {"url": ""}}
        with self.changed:
            if method == "sendMessage":
                if self.reject_delivery:
                    self.reject_delivery = False
                    return 429, {"ok": False, "parameters": {"retry_after": 1}}
                self.delivered += 1
                with self.inbox.open("a") as inbox:
                    inbox.write(json.dumps([payload["chat_id"], payload["text"]]) + "\n")
                return 200, {"ok": True, "result": {"message_id": self.delivered}}
            assert method == "getUpdates"
            assert payload["timeout"] > 0 and payload["allowed_updates"] == ["message"]
            offset = payload.get("offset")
            self.offsets.append(offset)
            if offset is not None:
                self.updates = [update for update in self.updates if update["update_id"] >= offset]
            self.changed.notify_all()
            self.changed.wait_for(lambda: self.updates, timeout=8)
            return 200, {"ok": True, "result": list(self.updates)}

    def queue(self, *updates):
        with self.changed:
            self.updates.extend(updates)
            self.changed.notify_all()

    def wait_for_offset(self, offset, *, after=0):
        with self.changed:
            assert self.changed.wait_for(lambda: offset in self.offsets[after:], timeout=10)

    def close(self):
        self.shutdown()
        self.server_close()
        self.thread.join(timeout=5)


def cli_command():
    return [
        str(ROOT / "backend/.venv/bin/python"),
        "-c",
        FAKE_TELEGRAM_TRANSPORT + "\nfrom camera_path.telegram_auth_cli import run\nrun()",
        "poll",
    ]


@contextmanager
def run_poller(backend):
    with subprocess.Popen(
        cli_command(),
        cwd=backend.directory,
        env=backend.env,
        stdout=backend.log,
        stderr=backend.log,
    ) as process:
        try:
            yield process
        finally:
            if process.poll() is None:
                process.terminate()
            try:
                process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=5)
                raise
    assert process.returncode == 0


def test_polling_vps_enrollment_password_setup_recovery_and_login(tmp_path):
    with ExitStack() as lifetime:
        backend = Backend(tmp_path)
        lifetime.callback(backend.close)
        api = FakeTelegramApi(tmp_path / "telegram.jsonl")
        lifetime.callback(api.close)
        backend.env.update(
            CAMERA_PATH_ENVIRONMENT="production",
            CAMERA_PATH_AUTH_SECOND_FACTOR="telegram",
            CAMERA_PATH_AUTH_TELEGRAM_TRANSPORT="polling",
            CAMERA_PATH_AUTH_TELEGRAM_BOT_USERNAME="CameraPathTestBot",
            CAMERA_PATH_AUTH_TELEGRAM_BOT_TOKEN="123456:synthetic_token_used_for_testing",
            CAMERA_PATH_CLI_WEB_URL="https://frontend.example.test",
            CP_TEST_TELEGRAM_API=f"http://127.0.0.1:{api.server_port}",
        )
        backend.command = [
            str(ROOT / "backend/.venv/bin/python"),
            "-c",
            FAKE_TELEGRAM_TRANSPORT
            + "\nimport sys, uvicorn\n"
            + 'uvicorn.run("camera_path.api:app", host="127.0.0.1", port=int(sys.argv[1]))',
            str(backend.port),
        ]
        backend.setup(bootstrap_editor=True)

        worker = ExitStack()
        lifetime.callback(worker.close)
        worker.enter_context(run_poller(backend))
        api.wait_for_offset(None)
        backend.request("GET", "/health", timeout=2)
        backend.request(
            "POST",
            f"{TELEGRAM}/webhook",
            403,
            headers={"X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET},
            json={"message": {}},
        )
        competing = subprocess.run(
            cli_command(),
            cwd=backend.directory,
            env=backend.env,
            capture_output=True,
            text=True,
            timeout=10,
        )
        assert competing.returncode != 0 and "already holds this bot's lock" in competing.stderr

        def deliver_start(_, token):
            message = {
                "from": {"id": USER_ID, "is_bot": False, "username": "example_user"},
                "chat": {"id": CHAT_ID, "type": "private"},
                "text": f"/start {token}",
            }
            valid = {"update_id": 14, "message": message}
            api.queue(
                {"update_id": 12, "message": {**message, "chat": {"id": -99, "type": "group"}}},
                {"update_id": 13, "message": {**message, "from": {"id": USER_ID, "is_bot": True}}},
                valid,
                valid,
            )
            api.wait_for_offset(15)
            assert api.delivered == 1
            worker.close()
            seen = len(api.offsets)
            api.queue(valid)
            worker.enter_context(run_poller(backend))
            api.wait_for_offset(None, after=seen)
            api.wait_for_offset(15, after=seen)
            assert api.delivered == 1

        password_challenge(backend, expected=401)
        enroll_from_host(backend, deliver_start)
        reset_password(backend)
        telegram_sign_in(backend)
        linked = backend.request("GET", TELEGRAM).json()["identity"]
        assert linked["external_user_id"] == str(USER_ID)

        reset_password(backend)
        backend.request("GET", f"{AUTH}/session", 401)
        telegram_sign_in(backend)
        assert backend.request("GET", TELEGRAM).json()["identity"] == linked
