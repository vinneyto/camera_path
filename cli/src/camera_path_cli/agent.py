"""Run Camera Path job commands with a preissued agent key."""

import argparse
import json
import os
import re
import stat
import sys
import tomllib
from pathlib import Path
from urllib.parse import urlsplit
from uuid import UUID

import httpx

CONFIG = Path("/etc/camera-path/agent.toml")
KEY_PATTERN = re.compile(rb"cpkey_[A-Za-z0-9_-]{43}")
MAX_JOB_BYTES = 1024 * 1024


def _read_config(path: Path) -> tuple[str, Path]:
    with path.open("rb") as file:
        data = tomllib.load(file)
    address = data.get("api_url")
    key_path = data.get("key_file")
    if not isinstance(address, str) or not isinstance(key_path, str):
        raise ValueError("Set api_url and key_file in the agent CLI configuration.")
    url = urlsplit(address)
    if (
        not url.hostname
        or url.username is not None
        or url.password is not None
        or url.query
        or url.fragment
        or url.path.rstrip("/") not in ("", "/api/v1")
        or (
            url.scheme != "https"
            and not (url.scheme == "http" and url.hostname in {"127.0.0.1", "::1"})
        )
    ):
        raise ValueError("Configure an HTTPS API origin or an HTTP loopback address.")
    key_file = Path(key_path)
    if not key_file.is_absolute():
        raise ValueError("Configure an absolute agent key file path.")
    return f"{url.scheme}://{url.netloc}/api/v1/", key_file


def _read_key(path: Path) -> str:
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor, "rb") as file:
        metadata = os.fstat(file.fileno())
        if (
            not stat.S_ISREG(metadata.st_mode)
            or metadata.st_uid != os.geteuid()
            or metadata.st_mode & 0o077
        ):
            raise ValueError("Use a private agent key file owned by the current user.")
        key = file.read(128).strip()
    if not KEY_PATTERN.fullmatch(key):
        raise ValueError("The agent key file has an invalid format.")
    return key.decode("ascii")


def _read_job(path: str) -> dict:
    if path == "-":
        content = sys.stdin.buffer.read(MAX_JOB_BYTES + 1)
    else:
        with Path(path).open("rb") as file:
            content = file.read(MAX_JOB_BYTES + 1)
    if len(content) > MAX_JOB_BYTES:
        raise ValueError("Job JSON exceeds the 1 MiB input limit.")
    try:
        job = json.loads(content)
        if not isinstance(job, dict):
            raise ValueError
        return job
    except (ValueError, RecursionError):
        raise ValueError("Supply a JSON object with the job definition.") from None


def _create(client: httpx.Client, args: argparse.Namespace) -> httpx.Response:
    return client.post("jobs", json=_read_job(args.file))


def _start(client: httpx.Client, args: argparse.Namespace) -> httpx.Response:
    return client.post(f"jobs/{args.job_id}/start")


def _status(client: httpx.Client, args: argparse.Namespace) -> httpx.Response:
    return client.get(f"jobs/{args.job_id}")


def run(config_path: Path = CONFIG) -> None:
    parser = argparse.ArgumentParser(description="Work with Camera Path jobs using an agent key")
    commands = parser.add_subparsers(required=True)
    create = commands.add_parser("create", help="Create a job draft from JSON")
    create.add_argument("file", help="Job JSON file, or - to read stdin")
    create.set_defaults(operation=_create)
    start = commands.add_parser("start", help="Queue an existing job")
    start.add_argument("job_id", type=UUID)
    start.set_defaults(operation=_start)
    status = commands.add_parser("status", help="Read a job")
    status.add_argument("job_id", type=UUID)
    status.set_defaults(operation=_status)
    args = parser.parse_args()
    if os.name != "posix":
        parser.exit(1, "This CLI uses POSIX file permissions for the agent key.\n")

    try:
        api, key_file = _read_config(config_path)
        with httpx.Client(
            base_url=api,
            headers={"Authorization": f"Bearer {_read_key(key_file)}"},
            timeout=20,
            follow_redirects=False,
            trust_env=False,
        ) as client:
            response = args.operation(client, args)
            response.raise_for_status()
            print(json.dumps(response.json(), ensure_ascii=True))
    except httpx.HTTPStatusError as error:
        parser.exit(1, f"Camera Path request failed (HTTP {error.response.status_code}).\n")
    except httpx.InvalidURL:
        parser.exit(1, "The configured Camera Path API URL is invalid.\n")
    except httpx.HTTPError:
        parser.exit(1, "Could not connect to the configured Camera Path API.\n")
    except OSError:
        parser.exit(1, "Could not read the agent configuration, key file or job input.\n")
    except tomllib.TOMLDecodeError:
        parser.exit(1, "The agent CLI configuration must contain valid TOML.\n")
    except ValueError as error:
        parser.exit(1, f"{error}\n")
