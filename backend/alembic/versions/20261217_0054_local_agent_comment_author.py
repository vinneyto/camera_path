"""Preserve local agent attribution on comment thread messages."""

import sqlalchemy as sa

from alembic import op

revision = "20261217_0054"
down_revision = "20261217_0053"
branch_labels = None
depends_on = None


def _begin() -> None:
    if op.get_context().dialect.name == "sqlite":
        op.execute("UPDATE projects SET revision = revision WHERE 0")


def upgrade() -> None:
    _begin()
    op.add_column("comment_messages", sa.Column("author_kind", sa.Text(), nullable=True))


def downgrade() -> None:
    _begin()
    connection = op.get_bind()
    archives = sa.table("archived_comment_threads", sa.column("snapshot", sa.JSON()))
    if connection.scalar(
        sa.text("SELECT 1 FROM comment_messages WHERE author_kind IS NOT NULL LIMIT 1")
    ) or any(
        message.get("author_kind") is not None
        for snapshot in connection.scalars(sa.select(archives.c.snapshot))
        for message in snapshot["messages"]
    ):
        raise RuntimeError("Comment author attribution must be retained for local agent messages")
    op.drop_column("comment_messages", "author_kind")
