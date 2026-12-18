"""Record the private Runs settlement outcome without replaying older events."""

import sqlalchemy as sa

from alembic import op

revision = "20261218_0059"
down_revision = "20261218_0058"
branch_labels = None
depends_on = None

TABLE = "comment_event_outbox"


def _begin() -> None:
    if op.get_context().dialect.name == "sqlite":
        op.execute("UPDATE projects SET revision = revision WHERE 0")


def upgrade() -> None:
    _begin()
    op.add_column(TABLE, sa.Column("hermes_settlement", sa.Text(), nullable=True))


def downgrade() -> None:
    _begin()
    op.drop_column(TABLE, "hermes_settlement")