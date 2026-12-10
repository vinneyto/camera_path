"""Log request failures using metadata and traceback locations without payloads."""

import logging
import re
from pathlib import Path
from traceback import walk_tb

from fastapi import Request
from httpx import HTTPError, HTTPStatusError
from starlette.types import ASGIApp, Receive, Scope, Send
from uvicorn.logging import DefaultFormatter

logger = logging.getLogger(__name__)
IDENTIFIER = re.compile(r"[a-zA-Z0-9_.:-]{1,128}")


def _identifier(value: object) -> str:
    if (
        isinstance(value, str)
        and IDENTIFIER.fullmatch(value)
        and not value.lower().startswith(("sk-", "cpkey_", "eyj"))
    ):
        return value
    return "-"


def _location(error: BaseException) -> str:
    frames = [
        f"{Path(frame.f_code.co_filename).name}:{line}:{frame.f_code.co_name}"
        for frame, line in walk_tb(error.__traceback__)
        if frame.f_globals.get("__name__", "").startswith("camera_path.")
    ]
    return " > ".join(frames[-4:]) or "-"


def log_request_failure(request: Request, error: Exception, status: int) -> None:
    from openai import APIError, APIStatusError

    route = request.scope.get("route")
    operation = getattr(route, "operation_id", None) or getattr(route, "name", "-")
    provider_status = provider_code = provider_request_id = "-"
    provider = "-"
    cause: BaseException | None = error
    seen = set()
    while cause is not None and id(cause) not in seen:
        seen.add(id(cause))
        if isinstance(cause, APIError):
            provider = "openai"
            provider_code = _identifier(cause.code)
            if isinstance(cause, APIStatusError):
                provider_status = cause.status_code
                provider_request_id = _identifier(cause.request_id)
            break
        if isinstance(cause, HTTPError):
            provider = "http"
            if isinstance(cause, HTTPStatusError):
                provider_status = cause.response.status_code
                provider_request_id = _identifier(cause.response.headers.get("x-request-id"))
            break
        if type(cause).__module__.startswith("botocore."):
            from botocore.exceptions import ClientError

            if isinstance(cause, ClientError):
                provider = "aws"
                metadata = cause.response.get("ResponseMetadata", {})
                provider_status = metadata.get("HTTPStatusCode", "-")
                provider_request_id = _identifier(metadata.get("RequestId"))
                provider_code = _identifier(cause.response.get("Error", {}).get("Code"))
                break
        cause = cause.__cause__
    logger.error(
        "Request failed method=%s operation=%s status=%s request_id=%s "
        "error=%s location=%s provider=%s provider_status=%s provider_code=%s "
        "provider_request_id=%s",
        request.method,
        operation,
        status,
        _identifier(request.headers.get("x-request-id")),
        type(error).__name__,
        _location(error),
        provider,
        provider_status,
        provider_code,
        provider_request_id,
    )


class RequestFailureLogging:
    def __init__(self, app: ASGIApp):
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        try:
            await self.app(scope, receive, send)
        except Exception as error:
            log_request_failure(Request(scope), error, 500)
            raise


class SafeASGIFormatter(DefaultFormatter):
    """Uvicorn re-logs propagated errors. Keep their locations, without exception text."""

    def format(self, record: logging.LogRecord) -> str:
        if (
            record.name == "uvicorn.error"
            and record.exc_info
            and (record.getMessage().startswith("Exception in ASGI application"))
        ):
            error = record.exc_info[1]
            if error is not None:
                record = logging.makeLogRecord(
                    {
                        **vars(record),
                        "msg": "Exception in ASGI application error=%s location=%s",
                        "args": (type(error).__name__, _location(error)),
                        "exc_info": None,
                        "exc_text": None,
                    }
                )
        return super().format(record)
