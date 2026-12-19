"""Make comment documents canonical and introduce Gateway event v5."""

import sqlalchemy as sa

from alembic import op

revision = "20261219_0062"
down_revision = "20261219_0061"
branch_labels = None
depends_on = None


def _begin():
    bind = op.get_bind()
    if bind.dialect.name == "sqlite":
        if bind.exec_driver_sql("PRAGMA foreign_keys").scalar_one():
            raise RuntimeError("Comment document migration requires foreign_keys=OFF")
        # Begin the write transaction before any SQLite DDL; batch copies reference live tables.
        op.execute("UPDATE projects SET revision = revision WHERE 0")
    return bind


def _check_fks(bind):
    if bind.dialect.name == "sqlite" and bind.exec_driver_sql("PRAGMA foreign_key_check").first():
        raise RuntimeError("Comment document migration left a dangling foreign key")


def _tables(bind):
    meta = sa.MetaData()
    return [
        sa.Table(name, meta, autoload_with=bind, resolve_fks=False)
        for name in (
            "comment_messages", "comment_pins", "archived_comment_threads", "anchors",
            "comment_submissions", "comment_event_outbox",
        )
    ]


def _metadata(message, project, pin, has_receipt=False, has_event=False):
    origin = message.get("gateway_origin")
    if message.get("author_kind") is not None or (origin is not None and not has_event):
        return {}
    # A scoped owner event or a thread submission receipt with no local-agent attribution
    # is durable evidence. Legacy pin creation had neither for editors or API-key clients.
    if has_event or has_receipt:
        return {"source": "camera_path", "project_id": project, "thread_id": pin}
    return {}


def _document(text, metadata):
    return {"version": 1, "text": text, "metadata": metadata}


def _checked_text(document, metadata):
    if (not isinstance(document, dict) or type(document.get("version")) is not int
            or not isinstance(document.get("text"), str)
            or document != _document(document["text"], metadata)):
        raise RuntimeError("Cannot downgrade without losing comment document metadata or version")
    return document["text"]


def _live_rows(bind, messages, pins, receipts, events):
    receipt = sa.exists().where(
        receipts.c.message_id == messages.c.id, receipts.c.project_id == pins.c.project_id,
    )
    event = sa.exists().where(
        events.c.message_id == messages.c.id, events.c.project_id == pins.c.project_id,
        events.c.pin_id == pins.c.id,
    )
    query = sa.select(
        messages, pins.c.project_id, receipt.label("has_receipt"), event.label("has_event"),
    ).join_from(messages, pins, pins.c.id == messages.c.pin_id)
    yield from bind.execute(query.order_by(messages.c.sequence)).mappings()


def _transform_archives(bind, archives, anchors, receipts, suspended, *, upgrade):
    query = sa.select(archives, anchors.c.project_id).join(
        anchors, anchors.c.id == archives.c.anchor_id,
    )
    for row in bind.execute(query).mappings().all():
        pin = row["anchor_id"]
        snap = row["snapshot"]
        if pin in suspended:
            if upgrade:
                # Relational suspension already owns the full thread, including all sidecars.
                replaced = {"base", "status", "text", "messages"}
                snap = {k: v for k, v in snap.items() if k not in replaced}
            else:
                snap = {**snap, **suspended[pin]}
        elif isinstance(snap, dict) and snap.get("messages"):
            messages = []
            for old in snap["messages"]:
                message = dict(old)
                has_receipt = bind.scalar(sa.select(sa.exists().where(
                    receipts.c.project_id == row["project_id"],
                    receipts.c.message_id == message["id"],
                )))
                metadata = _metadata(message, row["project_id"], pin, has_receipt)
                if upgrade:
                    message["document"] = _document(message.pop("text"), metadata)
                else:
                    message["text"] = _checked_text(message.pop("document"), metadata)
                messages.append(message)
            snap = {**snap, "messages": messages}
            if upgrade:
                if snap.pop("text") != messages[0]["document"]["text"]:
                    raise RuntimeError("Archived comment preview does not match its first message")
            else:
                snap["text"] = messages[0]["text"]
        else:
            continue  # Retain malformed/empty archives exactly; no provenance can be recovered.
        bind.execute(archives.update().where(archives.c.anchor_id == pin).values(snapshot=snap))


def upgrade() -> None:
    bind = _begin()
    op.add_column("comment_messages", sa.Column("document", sa.JSON(none_as_null=True)))
    messages, pins, archives, anchors, receipts, events = _tables(bind)
    preview = messages.alias("preview")
    invalid = sa.select(pins.c.id).outerjoin(
        preview, (preview.c.id == pins.c.id) & (preview.c.pin_id == pins.c.id),
    ).where(sa.or_(preview.c.id.is_(None), preview.c.text != pins.c.text)).limit(1)
    if bind.scalar(invalid) is not None:
        raise RuntimeError("Comment pin preview does not match its first message")
    for row in _live_rows(bind, messages, pins, receipts, events):
        metadata = _metadata(
            row, row["project_id"], row["pin_id"], row["has_receipt"], row["has_event"],
        )
        bind.execute(messages.update().where(messages.c.id == row["id"]).values(
            document=_document(row["text"], metadata),
        ))
    suspended = set(bind.scalars(sa.select(pins.c.suspended_by_anchor_id))) - {None}
    _transform_archives(bind, archives, anchors, receipts, suspended, upgrade=True)
    with op.batch_alter_table("comment_messages") as batch:
        batch.alter_column("document", existing_type=sa.JSON(), nullable=False)
        batch.drop_column("text")
    op.drop_column("comment_pins", "text")
    _check_fks(bind)


def downgrade() -> None:
    bind = _begin()
    # The preceding worker cannot fence, retry or project v5, including ACKed turns.
    has_v5 = sa.text("SELECT 1 FROM comment_event_outbox WHERE version = 5 LIMIT 1")
    if bind.scalar(has_v5):
        raise RuntimeError("Cannot downgrade with Gateway v5 events; disable the trigger instead")
    op.add_column("comment_messages", sa.Column("text", sa.Text()))
    op.add_column("comment_pins", sa.Column("text", sa.Text()))
    messages, pins, archives, anchors, receipts, events = _tables(bind)
    raised_pins = sa.select(pins).where(pins.c.suspended_by_anchor_id.is_not(None))
    suspended = {
        row["id"]: {
            "base": [row[f"position_{axis}"] for axis in "xyz"], "status": row["status"],
            "messages": [],
        }
        for row in bind.execute(raised_pins).mappings()
    }
    for row in _live_rows(bind, messages, pins, receipts, events):
        pin = row["pin_id"]
        metadata = _metadata(row, row["project_id"], pin, row["has_receipt"], row["has_event"])
        text = _checked_text(row["document"], metadata)
        bind.execute(messages.update().where(messages.c.id == row["id"]).values(text=text))
        if row["id"] == pin:
            bind.execute(pins.update().where(pins.c.id == pin).values(text=text))
            if pin in suspended:
                suspended[pin]["text"] = text
        if pin in suspended:
            preview = {k: row[k] for k in ("id", "created_at", "edited_at", "is_solution")}
            preview.update({k: row[k] for k in ("author_kind", "scene_view") if row[k] is not None})
            suspended[pin]["messages"].append({**preview, "text": text})
    _transform_archives(bind, archives, anchors, receipts, suspended, upgrade=False)
    with op.batch_alter_table("comment_messages") as batch:
        batch.alter_column("text", existing_type=sa.Text(), nullable=False)
        batch.drop_column("document")
    with op.batch_alter_table("comment_pins") as batch:
        batch.alter_column("text", existing_type=sa.Text(), nullable=False)
    _check_fks(bind)
