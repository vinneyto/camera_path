"""Retire the external transports, preserving visible history and chat receipts."""

import sqlalchemy as sa
from alembic.script import ScriptDirectory

from alembic import op

revision = "20261220_0062"
down_revision = "20261219_0061"
branch_labels = None
depends_on = None


def _begin() -> None:
    if op.get_context().dialect.name == "sqlite":
        # Begin a physical SQLite transaction before DDL.
        op.execute("UPDATE projects SET revision = revision WHERE 0")


def upgrade() -> None:
    _begin()
    op.add_column("comment_messages", sa.Column("display_sequence", sa.Integer(), nullable=True))
    # The old read path moved mapped messages only among their original slots,
    # leaving unmapped notes and solutions in place. Freeze those overrides now,
    # without editing the insertion sequence (used by archive/restore), IDs or content.
    op.execute(
        "WITH slots AS ("
        " SELECT sequence, pin_id, row_number() OVER (PARTITION BY pin_id ORDER BY sequence) AS n"
        " FROM comment_messages WHERE gateway_order IS NOT NULL"
        "), ordered AS ("
        " SELECT sequence, pin_id, row_number() OVER ("
        " PARTITION BY pin_id ORDER BY gateway_order, sequence) AS n"
        " FROM comment_messages WHERE gateway_order IS NOT NULL"
        ") UPDATE comment_messages SET display_sequence = slots.sequence"
        " FROM ordered JOIN slots USING (pin_id, n)"
        " WHERE comment_messages.sequence = ordered.sequence AND ordered.sequence <> slots.sequence"
    )
    op.drop_table("comment_event_outbox")
    op.drop_table("comment_gateway_threads")
    op.drop_index("ux_comment_messages_gateway_origin", table_name="comment_messages")
    for column in ("gateway_origin", "gateway_order", "gateway_started"):
        op.drop_column("comment_messages", column)
    op.drop_column("comment_pins", "marker_epoch")
    # Keep historical answers and fences against repeating an ambiguously completed turn.
    op.rename_table("hermes_chat_turns", "legacy_chat_turn_receipts")


def downgrade() -> None:
    _begin()
    # Reconstruct the exact old transport schema, never its discarded bindings or work.
    config = op.get_context().config
    assert config is not None
    scripts = ScriptDirectory.from_config(config)
    for revision_id in (
        "20261217_0053",
        "20261218_0056",
        "20261218_0057",
        "20261218_0058",
        "20261218_0059",
        "20261219_0060",
    ):
        scripts.get_revision(revision_id).module.upgrade()
    op.add_column(
        "comment_pins", sa.Column("marker_epoch", sa.Integer(), server_default="0", nullable=False)
    )
    # The predecessor sorts only rows with gateway_order set. The displaced
    # rows still form exactly the same set of slots; fixed points remain in place.
    op.execute("UPDATE comment_messages SET gateway_order = display_sequence")
    op.drop_column("comment_messages", "display_sequence")
    op.rename_table("legacy_chat_turn_receipts", "hermes_chat_turns")
