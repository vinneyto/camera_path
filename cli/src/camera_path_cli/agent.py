"""Run Camera Path client API operations with a preissued agent key."""

import argparse
import json
import os
import re
import stat
import sys
import tomllib
from importlib.resources import files
from pathlib import Path
from urllib.parse import urlsplit
from uuid import UUID

import httpx

CONFIG = Path("/etc/camera-path/agent.toml")
KEY_PATTERN = re.compile(rb"cpkey_[A-Za-z0-9_-]{43}")
IMAGE_FORMATS = {"png", "jpg", "jpeg", "webp"}
LIBRARY_FORMATS = IMAGE_FORMATS | {"ply", "sog"}
OPERATIONS = json.loads(
    files("camera_path_cli").joinpath("agent_operations.json").read_text(encoding="utf-8")
)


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


def _read_json(path: str) -> dict:
    try:
        if path == "-":
            data = json.load(sys.stdin.buffer)
        else:
            with Path(path).open("rb") as file:
                data = json.load(file)
        if not isinstance(data, dict):
            raise ValueError
        return data
    except (ValueError, RecursionError):
        raise ValueError("Supply a JSON object for the request body.") from None


def _path_id(value: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9_.-]+", value) or value in {".", ".."}:
        raise ValueError("Supply a Camera Path resource ID without path separators.")
    return value


def _revision(value: str) -> str:
    match = re.fullmatch(r'(?:([0-9]+)|"([0-9]+)")', value)
    if not match:
        raise argparse.ArgumentTypeError("Use the project revision number or its quoted ETag.")
    return f'"{match[1] or match[2]}"'


def _response_json(response: httpx.Response):
    response.raise_for_status()
    try:
        return None if response.status_code == 204 else response.json()
    except ValueError:
        raise ValueError("Camera Path returned an invalid JSON response.") from None


def _write_json(response: httpx.Response, *, with_etag: bool = False) -> None:
    result = _response_json(response)
    if with_etag:
        result = {"etag": response.headers.get("ETag"), "data": result}
    print(json.dumps(result, ensure_ascii=True))


def _write_stream(response: httpx.Response, *, flush: bool = False) -> None:
    response.raise_for_status()
    output = sys.stdout.buffer
    for chunk in response.iter_bytes():
        output.write(chunk)
        if flush:
            output.flush()


def _invoke(client: httpx.Client, args: argparse.Namespace) -> None:
    operation = args.operation
    path = operation["path"].format(
        **{key: _path_id(str(getattr(args, key))) for key in operation.get("path_parameters", ())}
    )
    query = {
        key: getattr(args, key)
        for key in operation.get("boolean_queries", ())
        if getattr(args, key) is not None
    }
    headers = {"If-Match": args.if_match} if operation.get("revision") else {}
    body = _read_json(args.json_file) if operation.get("body") else None
    output = operation.get("output")
    if output:
        timeout = httpx.Timeout(20, read=None) if output == "sse" else httpx.Timeout(20)
        with client.stream(
            operation["method"], path, params=query, headers=headers, json=body, timeout=timeout
        ) as response:
            _write_stream(response, flush=output == "sse")
    else:
        response = client.request(
            operation["method"], path, params=query, headers=headers, json=body
        )
        _write_json(response, with_etag=args.with_etag)


def _storage_url(client: httpx.Client, value: str | None) -> httpx.URL:
    if not isinstance(value, str) or not value:
        raise ValueError("Camera Path did not return a file URL.")
    url = httpx.URL(value)
    origin = client.base_url
    same_origin = (url.scheme, url.host, url.port) == (origin.scheme, origin.host, origin.port)
    if not url.host or url.userinfo or url.fragment or (url.scheme != "https" and not same_origin):
        raise ValueError("The backend returned an invalid file URL.")
    return url


def _upload(client: httpx.Client, args: argparse.Namespace) -> None:
    project_id = getattr(args, "project_id", None)
    payload = _read_json(args.json_file) if args.json_file else {}
    format_ = payload.setdefault("format", args.file.suffix[1:].lower())
    if not isinstance(format_, str) or format_ not in (
        IMAGE_FORMATS if project_id else LIBRARY_FORMATS
    ):
        raise ValueError("Choose a supported asset format or file extension.")
    if args.name is not None:
        payload["name"] = args.name
    else:
        payload.setdefault("name", args.file.name)
    collection = f"projects/{_path_id(project_id)}/chat/attachments" if project_id else "library"
    reserve_path = collection if project_id else f"{collection}/uploads"
    descriptor = os.open(args.file, os.O_RDONLY | os.O_NONBLOCK)
    with os.fdopen(descriptor, "rb") as file:
        metadata = os.fstat(file.fileno())
        if not stat.S_ISREG(metadata.st_mode):
            raise ValueError("Choose a regular file to upload.")
        payload["size_bytes"] = metadata.st_size
        response = client.post(reserve_path, json=payload)
        reservation = _response_json(response)
        if not isinstance(reservation, dict) or not isinstance(reservation.get("id"), str):
            raise ValueError("Camera Path did not return an upload ID.")
        asset_id = _path_id(reservation["id"])
        url = _storage_url(client, reservation.get("upload_url"))
        local_path = f"library/{asset_id}/content"
        headers = {"Content-Length": str(metadata.st_size)}
        chunks = iter(lambda: file.read(64 * 1024), b"")
        if url == client.base_url.join(local_path):
            upload = client.put(local_path, content=chunks, headers=headers, timeout=60)
        else:
            with httpx.Client(timeout=60, follow_redirects=False, trust_env=False) as storage:
                upload = storage.put(url, content=chunks, headers=headers)
        upload.raise_for_status()
    _write_json(client.post(f"{collection}/{asset_id}/complete"))


def _download(client: httpx.Client, args: argparse.Namespace) -> None:
    asset = _response_json(client.get(f"library/{_path_id(args.asset_id)}"))
    if not isinstance(asset, dict):
        raise ValueError("Camera Path did not return library file metadata.")
    if args.file_id:
        url = next(
            (
                item.get("download_url")
                for item in asset.get("files", ())
                if item["id"] == args.file_id
            ),
            None,
        )
    else:
        url = asset.get("download_url")
    with (
        httpx.Client(timeout=60, follow_redirects=False, trust_env=False) as storage,
        storage.stream("GET", _storage_url(client, url)) as response,
    ):
        _write_stream(response)


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Use the Camera Path client API with an agent key")
    commands = parser.add_subparsers(required=True, dest="command", metavar="COMMAND")
    commands.add_parser(
        "operations", help="List all client API operation IDs and arguments as JSON"
    )
    for name, operation in OPERATIONS.items():
        help_text = operation["summary"]
        if operation.get("auth") == "approved-local-agent":
            help_text += " (requires an operator-approved local agent key)"
        if operation.get("auth") == "self-issued-local-client":
            help_text += " (requires a self-issued local client key"
            if operation["method"] == "DELETE":
                help_text += " with destructive permission"
            help_text += ")"
        command = commands.add_parser(name, help=help_text, description=help_text)
        for key in operation.get("path_parameters", ()):
            command.add_argument("--" + key.replace("_", "-"), required=True)
        for key in operation.get("boolean_queries", ()):
            command.add_argument(
                "--" + key.replace("_", "-"), action=argparse.BooleanOptionalAction
            )
        if operation.get("revision"):
            command.add_argument(
                "--if-match", type=_revision, required=True, help="Project revision or ETag"
            )
        if operation.get("body"):
            command.add_argument(
                "--json", dest="json_file", required=True, help="JSON file or - for stdin"
            )
        if not operation.get("output"):
            command.add_argument(
                "--with-etag", action="store_true", help="Wrap the response as {etag, data}"
            )
        command.set_defaults(operation=operation, action=_invoke)

    create = commands.add_parser("create", help="Create a job draft from JSON")
    create.add_argument("json_file", metavar="file", help="JSON file or - for stdin")
    create.set_defaults(operation=OPERATIONS["createJob"], action=_invoke, with_etag=False)
    for name, operation_id in (("start", "startJob"), ("status", "getJob")):
        command = commands.add_parser(name, help=OPERATIONS[operation_id]["summary"])
        command.add_argument("job_id", type=UUID)
        command.set_defaults(operation=OPERATIONS[operation_id], action=_invoke, with_etag=False)

    upload = commands.add_parser("uploadLibraryAsset", help="Upload and publish a library file")
    chat = commands.add_parser("uploadChatAttachment", help="Upload an image into a project chat")
    chat.add_argument("--project-id", required=True)
    for command in (upload, chat):
        command.add_argument("--file", type=Path, required=True)
        command.add_argument("--name", help="Asset name, defaults to the filename")
        command.add_argument("--json", dest="json_file", help="Optional upload metadata, file or -")
        command.set_defaults(action=_upload)
    download = commands.add_parser("downloadLibraryAsset", help="Write a library file to stdout")
    download.add_argument("--asset-id", required=True)
    download.add_argument("--file-id", help="File ID, defaults to the primary file")
    download.set_defaults(action=_download)
    return parser


def run(config_path: Path = CONFIG) -> None:
    parser = _parser()
    args = parser.parse_args()
    if args.command == "operations":
        print(json.dumps(OPERATIONS, ensure_ascii=True))
        return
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
            args.action(client, args)
    except httpx.HTTPStatusError as error:
        parser.exit(1, f"Camera Path request failed (HTTP {error.response.status_code}).\n")
    except httpx.InvalidURL:
        parser.exit(1, "The configured Camera Path API URL is invalid.\n")
    except httpx.HTTPError:
        parser.exit(1, "Could not connect to the configured Camera Path API.\n")
    except OSError:
        parser.exit(1, "Could not read the agent configuration, key file or command input.\n")
    except tomllib.TOMLDecodeError:
        parser.exit(1, "The agent CLI configuration must contain valid TOML.\n")
    except ValueError as error:
        parser.exit(1, f"{error}\n")
    except KeyboardInterrupt:
        parser.exit(130)
