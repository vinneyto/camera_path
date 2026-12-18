"""Record the authenticated publisher on new comment events only."""

import sqlalchemy as sa

from alembic import op

revision = "20261218_0056"
down_revision = "20261218_0055"
branch_labels = None
depends_on = None


def _begin() -> None:
    if op.get_context().dialect.name == "sqlite":
        op.execute("UPDATE projects SET revision = revision WHERE 0")


def upgrade() -> None:
    _begin()
    op.add_column("comment_event_outbox", sa.Column("publisher_username", sa.Text(), nullable=True))


def downgrade() -> None:
    _begin()
    op.drop_column("comment_event_outbox", "publisher_username")
