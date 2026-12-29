"""Independent read-only storage and wire assertions for the native annotation lane."""

import base64
import hashlib
import json
import sqlite3
import struct
from contextlib import closing, contextmanager
from uuid import UUID


def sha256(raw):
    return hashlib.sha256(raw).hexdigest()


@contextmanager
def read_sqlite(directory):
    uri = (directory / "db.sqlite3").as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True)) as db:
        db.row_factory = sqlite3.Row
        yield db


def canonical_rows(directory, project):
    with read_sqlite(directory) as db:
        return [
            dict(row)
            for row in db.execute(
                "SELECT * FROM scene_objects WHERE project_id = ? ORDER BY id", (project,)
            )
        ]


def stored_comment_counts(directory, project):
    with read_sqlite(directory) as db:
        return tuple(
            db.execute(
                """
            SELECT (SELECT count(*) FROM comment_pins WHERE project_id = :project),
                   (SELECT count(*) FROM comment_messages m JOIN comment_pins p ON p.id = m.pin_id
                     WHERE p.project_id = :project),
                   (SELECT count(*) FROM comment_submissions WHERE project_id = :project)
            """,
                {"project": project},
            ).fetchone()
        )


def png_size(raw):
    assert raw.startswith(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR") and len(raw) >= 33
    size = struct.unpack_from(">II", raw, 16)
    assert min(size) > 0
    return size


def annotation_receipt(sent, href):
    """Use the exact thread serializer contract, including omitted empty fields."""
    body, message = sent["body"], sent["receipt"]["message"]
    key = body["client_message_id"]
    assert str(UUID(key)) == key
    replay = dict(body["annotation"])
    raw = base64.b64decode(replay.pop("png_base64"), validate=True)
    width, height = png_size(raw)
    assert (width, height) == (replay["raster_width"], replay["raster_height"])
    (stroke,) = replay["strokes"]
    assert len(stroke["points"]) >= 5
    saved = message["annotation"]
    assert saved == {
        **replay,
        "library_asset_id": saved["library_asset_id"],
        "image_url": href,
        "thumbnail_url": f"{href}?thumbnail=true",
    }
    assert message["attachments"] == [{**saved, "kind": "screenshot"}]
    assert "file_attachments" not in message and "linked_project" not in message
    return raw, saved["library_asset_id"], replay


def stored_annotation(directory, project, key, *, primary_fields, raw, replay):
    """Join the exact receipt to its attachment and verify both storage objects."""
    with read_sqlite(directory) as db:
        (row,) = db.execute(
            """
            SELECT s.project_id, s.client_message_id, s.expected_revision,
                   s.message_id, m.pin_id, m.text, m.author_id,
                   p.proposal_id, p.preview_origin, p.scene_object_id,
                   p.position_x, p.position_y, p.position_z,
                   a.asset_id, a.replay, l.object_key, l.thumbnail_key, l.size_bytes,
                   f.sha256, f.id AS file_id, f.object_key AS file_object_key,
                   f.size_bytes AS file_size
            FROM comment_submissions AS s
            JOIN comment_messages AS m ON m.id = s.message_id
            JOIN comment_pins AS p ON p.id = m.pin_id AND p.project_id = s.project_id
            JOIN comment_message_attachments AS x ON x.message_id = m.id
            JOIN comment_annotations AS a ON a.asset_id = x.asset_id AND a.message_id = m.id
                 AND a.pin_id = p.id AND a.project_id = s.project_id
            JOIN library_assets AS l ON l.id = a.asset_id AND l.format = 'png'
            JOIN library_asset_files AS f ON f.asset_id = l.id AND f.is_primary = 1
            WHERE s.project_id = ? AND s.client_message_id = ?
            """,
            (project, key),
        ).fetchall()
        assert (
            db.execute(
                "SELECT count(*) FROM comment_annotations WHERE project_id = ?", (project,)
            ).fetchone()[0]
            == 1
        )
        assert (
            db.execute(
                "SELECT count(*) FROM comment_message_attachments WHERE message_id = ?",
                (row["message_id"],),
            ).fetchone()[0]
            == 1
        )
    asset = primary_fields["asset_id"]
    object_key = f"_comment_annotations/{asset}.png"
    thumb_key = f"_comment_annotations/{asset}-thumbnail.png"
    expected = {
        **primary_fields,
        "project_id": project,
        "client_message_id": key,
        "replay": replay,
        "size_bytes": len(raw),
        "file_size": len(raw),
        "sha256": sha256(raw),
        "file_id": "main",
        "object_key": object_key,
        "file_object_key": object_key,
        "thumbnail_key": thumb_key,
    }
    stored = dict(row)
    stored["replay"] = json.loads(stored["replay"])
    assert stored == expected
    library = directory / "library"
    assert (library / object_key).read_bytes() == raw
    thumb = (library / thumb_key).read_bytes()
    size = png_size(thumb)
    width, height = png_size(raw)
    assert max(size) == 480 < max(width, height)
    assert abs(size[0] * height - size[1] * width) <= max(width, height)
    assert len(thumb) < len(raw)
    return stored, thumb


def find_receipt(directory, project, key):
    """Diagnostics only: absence does not prove a handed-off POST never committed."""
    with read_sqlite(directory) as db:
        row = db.execute(
            """
            SELECT s.message_id, m.pin_id, a.asset_id
            FROM comment_submissions AS s
            JOIN comment_messages AS m ON m.id = s.message_id
            LEFT JOIN comment_annotations AS a
                 ON a.message_id = m.id AND a.project_id = s.project_id
            WHERE s.project_id = ? AND s.client_message_id = ?
            """,
            (project, key),
        ).fetchone()
    return dict(row) if row is not None else None
