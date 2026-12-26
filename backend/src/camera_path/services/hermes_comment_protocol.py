"""Encoding for the server side of the private Hermes comment transport."""

import json

MAX_CONTEXT_BYTES = 192 * 1024  # Matches the worker's complete response frame limit.


def response_bytes(response: dict, *, ensure_ascii: bool = True) -> bytes:
    wire = json.dumps(response, ensure_ascii=ensure_ascii, allow_nan=False, separators=(",", ":"))
    return (wire + "\n").encode()


def conversation_bytes(context: dict) -> bytes:
    return response_bytes({"conversation": context}, ensure_ascii=False)
