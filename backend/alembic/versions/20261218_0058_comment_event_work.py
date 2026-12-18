"""Persist event work claims and settlement with the admitted Runs event."""

import sqlalchemy as sa

from alembic import op

revision = "20261218_0058"
down_revision = "20261218_0057"
branch_labels = None
depends_on = None

TABLE = "comment_event_outbox"


def _begin() -> None:
    if op.get_context().dialect.name == "sqlite":
        op.execute("UPDATE projects SET revision = revision WHERE 0")


def upgrade() -> None:
    _begin()
    op.add_column(TABLE, sa.Column("work_started_at_ms", sa.BigInteger(), nullable=True))
    op.add_column(TABLE, sa.Column("work_reply_kind", sa.Text(), nullable=True))


def downgrade() -> None:
    _begin()
    op.drop_column(TABLE, "work_reply_kind")
    op.drop_column(TABLE, "work_started_at_ms")
