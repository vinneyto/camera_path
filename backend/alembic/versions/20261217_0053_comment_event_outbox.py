"""Persist opt-in comment message events without private content."""

import sqlalchemy as sa

from alembic import op

revision = "20261217_0053"
down_revision = "20261216_0052"
branch_labels = None
depends_on = None


def _begin() -> None:
    connection = op.get_bind()
    if connection.dialect.name == "sqlite":
        # Begin a physical SQLite transaction before DDL.
        connection.exec_driver_sql("UPDATE projects SET revision = revision WHERE 0")


def upgrade() -> None:
    _begin()
    op.create_table(
        "comment_event_outbox",
        sa.Column("event_id", sa.Text(), primary_key=True),
        sa.Column("project_id", sa.Text(), nullable=False),
        sa.Column("pin_id", sa.Text(), nullable=False),
        sa.Column("message_id", sa.Text(), nullable=False, unique=True),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("project_revision", sa.Integer(), nullable=False),
        sa.Column("has_annotation", sa.Boolean(), nullable=False),
        sa.Column("created_at_ms", sa.BigInteger(), nullable=False),
        sa.Column("attempts", sa.Integer(), nullable=False),
        sa.Column("next_attempt_ms", sa.BigInteger(), nullable=False),
        sa.Column("delivered_at_ms", sa.BigInteger(), nullable=True),
        sa.CheckConstraint("version > 0", name="ck_comment_event_version"),
        sa.CheckConstraint("attempts >= 0", name="ck_comment_event_attempts"),
        sa.ForeignKeyConstraint(["project_id"], ["projects.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["pin_id"], ["comment_pins.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["message_id"], ["comment_messages.id"], ondelete="CASCADE"),
    )
    op.create_index(
        "ix_comment_event_due",
        "comment_event_outbox",
        ["project_id", "delivered_at_ms", "next_attempt_ms", "event_id"],
    )
    op.create_index("ix_comment_event_pin", "comment_event_outbox", ["pin_id"])


def downgrade() -> None:
    _begin()
    op.drop_table("comment_event_outbox")
