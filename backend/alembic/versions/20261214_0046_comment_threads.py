"""Persist plain per-pin messages and idempotent submission receipts."""

import sqlalchemy as sa

from alembic import op

revision = "20261214_0046"
down_revision = "20261213_0045"
branch_labels = None
depends_on = None


def upgrade() -> None:
    if op.get_context().dialect.name == "sqlite":
        # Begin a physical SQLite transaction before DDL and the backfill.
        op.execute("UPDATE projects SET revision = revision WHERE 0")
    op.create_table(
        "comment_messages",
        sa.Column("sequence", sa.Integer(), primary_key=True),
        sa.Column("id", sa.Text(), nullable=False, unique=True),
        sa.Column(
            "pin_id",
            sa.Text(),
            sa.ForeignKey("comment_pins.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("text", sa.Text(), nullable=False),
        sa.Column("created_at", sa.BigInteger()),
        sa.Column("edited_at", sa.BigInteger()),
    )
    op.create_index("ix_comment_messages_pin_sequence", "comment_messages", ["pin_id", "sequence"])
    op.execute(
        "INSERT INTO comment_messages (id, pin_id, text) SELECT id, id, text FROM comment_pins"
    )
    op.create_table(
        "comment_submissions",
        sa.Column(
            "project_id",
            sa.Text(),
            sa.ForeignKey("projects.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("client_message_id", sa.Text(), primary_key=True),
        sa.Column("payload_hash", sa.Text(), nullable=False),
        sa.Column("message_id", sa.Text(), nullable=False),
        sa.Column("expected_revision", sa.Integer(), nullable=False),
    )


def downgrade() -> None:
    if op.get_context().dialect.name == "sqlite":
        op.execute("UPDATE projects SET revision = revision WHERE 0")
    # The legacy pin, current first-message text, and project revision survive.
    # Replies and submission receipts are lost.
    op.drop_table("comment_submissions")
    op.drop_table("comment_messages")
