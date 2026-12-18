"""Keep the stock Hermes admission receipt and fence retries to its destination."""

import sqlalchemy as sa

from alembic import op

revision = "20261218_0057"
down_revision = "20261218_0056"
branch_labels = None
depends_on = None

TABLE = "comment_event_outbox"
DUE_INDEX = "ix_comment_event_runs_due"


def _begin() -> None:
    if op.get_context().dialect.name == "sqlite":
        op.execute("UPDATE projects SET revision = revision WHERE 0")


def upgrade() -> None:
    _begin()
    op.add_column(TABLE, sa.Column("hermes_destination", sa.Text(), nullable=True))
    op.add_column(TABLE, sa.Column("hermes_run_id", sa.Text(), nullable=True))
    op.create_index(
        DUE_INDEX,
        TABLE,
        ["version", "publisher_username", "delivered_at_ms", "next_attempt_ms", "event_id"],
    )


def downgrade() -> None:
    _begin()
    op.drop_index(DUE_INDEX, table_name=TABLE)
    op.drop_column(TABLE, "hermes_run_id")
    op.drop_column(TABLE, "hermes_destination")
