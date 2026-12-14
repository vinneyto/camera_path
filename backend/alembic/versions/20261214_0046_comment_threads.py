"""Persist per-pin history and an explicit, independently claimed fix queue."""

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
        sa.Column("kind", sa.Text(), nullable=False),
        sa.Column(
            "reply_to_message_id",
            sa.Text(),
            sa.ForeignKey("comment_messages.id", ondelete="CASCADE"),
        ),
        sa.Column("event_id", sa.Text()),
        sa.Column("event_status", sa.Text()),
        sa.CheckConstraint("kind IN ('comment', 'progress', 'result')", name="ck_comment_kind"),
        sa.UniqueConstraint("reply_to_message_id", "event_id", name="uq_comment_message_event"),
    )
    op.create_index("ix_comment_messages_pin_sequence", "comment_messages", ["pin_id", "sequence"])
    op.execute(
        "INSERT INTO comment_messages (id, pin_id, text, kind) "
        "SELECT id, id, text, 'comment' FROM comment_pins"
    )
    op.create_table(
        "comment_fix_requests",
        sa.Column("id", sa.Text(), primary_key=True),
        sa.Column(
            "message_id",
            sa.Text(),
            sa.ForeignKey("comment_messages.id", ondelete="CASCADE"),
            nullable=False,
            unique=True,
        ),
        sa.Column("submitted_text", sa.Text(), nullable=False),
        sa.Column("created_at", sa.BigInteger(), nullable=False),
        sa.Column("status", sa.Text(), nullable=False),
        sa.Column("receiver_id", sa.Text()),
        sa.Column("claim_id", sa.Text()),
        sa.CheckConstraint(
            "status IN ('queued', 'claimed', 'succeeded', 'failed')", name="ck_comment_fix_status"
        ),
        sa.CheckConstraint(
            "(status = 'queued' AND receiver_id IS NULL AND claim_id IS NULL) OR "
            "(status <> 'queued' AND receiver_id IS NOT NULL AND claim_id IS NOT NULL)",
            name="ck_comment_fix_owner",
        ),
    )
    op.create_index("ix_comment_fix_queue", "comment_fix_requests", ["status", "created_at", "id"])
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
    # The legacy pin, current first-message text, and project revision survive. New history,
    # enqueue and delivery receipts do not; the operator must back up before downgrading.
    op.drop_table("comment_submissions")
    op.drop_table("comment_fix_requests")
    op.drop_table("comment_messages")
