"""Freeze the stock Runs input and record its local observation."""

import sqlalchemy as sa

from alembic import op

revision = "20261218_0058"
down_revision = "20261218_0057"
branch_labels = None
depends_on = None

TABLE = "comment_event_outbox"


def upgrade() -> None:
    if op.get_context().dialect.name == "sqlite":
        op.execute("UPDATE projects SET revision = revision WHERE 0")
    op.add_column(TABLE, sa.Column("hermes_input", sa.Text(), nullable=True))
    op.add_column(TABLE, sa.Column("hermes_observation", sa.Text(), nullable=True))


def downgrade() -> None:
    if op.get_context().dialect.name == "sqlite":
        op.execute("UPDATE projects SET revision = revision WHERE 0")
    # Older workers must not dispatch the newer events; discard them with their snapshots.
    op.execute(f"DELETE FROM {TABLE} WHERE version = 3")
    op.drop_column(TABLE, "hermes_observation")
    op.drop_column(TABLE, "hermes_input")