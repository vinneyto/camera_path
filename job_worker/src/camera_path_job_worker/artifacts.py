"""Artifact metadata and atomic writes for the worker journal."""

import hashlib
import json


def file_metadata(path, file_id):
    with path.open("rb") as fh:
        digest = hashlib.file_digest(fh, "sha256").hexdigest()
    return {
        "file_id": file_id,
        "format": path.suffix.removeprefix("."),
        "size_bytes": path.stat().st_size,
        "sha256": digest,
    }


def save_json(path, value):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(value), encoding="utf-8")
    tmp.replace(path)
