"""Persist per-pin workflow status and distinguish actual solution messages."""

import sqlalchemy as sa

from alembic import op

revision = "20261215_0047"
down_revision = "20261214_0046"
branch_labels = None
depends_on = None


def upgrade() -> None:
    if op.get_context().dialect.name == "sqlite":
        # Start a physical transaction before issuing either ALTER TABLE.
        op.execute("UPDATE projects SET revision = revision WHERE 0")
    op.add_column(
        "comment_pins",
        sa.Column(
            "status",
            sa.String(15),
            sa.CheckConstraint(
                "status IN ('not_in_progress', 'in_progress', 'done')",
                name="ck_comment_pins_status",
            ),
            nullable=False,
            server_default="not_in_progress",
        ),
    )
    op.add_column(
        "comment_messages",
        sa.Column("is_solution", sa.Boolean(), nullable=False, server_default=sa.false()),
    )


def downgrade() -> None:
    if op.get_context().dialect.name == "sqlite":
        op.execute("UPDATE projects SET revision = revision WHERE 0")
    # Keep all text (including solutions) and submission receipts.
    op.drop_column("comment_messages", "is_solution")
    op.drop_column("comment_pins", "status")
