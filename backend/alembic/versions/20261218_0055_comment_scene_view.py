"""Preserve private send-time scene views with comment messages."""

import sqlalchemy as sa

from alembic import op

revision = "20261218_0055"
down_revision = "20261217_0054"
branch_labels = None
depends_on = None


def _begin() -> None:
    if op.get_context().dialect.name == "sqlite":
        op.execute("UPDATE projects SET revision = revision WHERE 0")


def upgrade() -> None:
    _begin()
    op.add_column(
        "comment_messages", sa.Column("scene_view", sa.JSON(none_as_null=True), nullable=True)
    )


def downgrade() -> None:
    _begin()
    connection = op.get_bind()
    archives = sa.table("archived_comment_threads", sa.column("snapshot", sa.JSON()))
    # Dropping a view would also invalidate the original submission's replay receipt.
    if connection.scalar(
        sa.text("SELECT 1 FROM comment_messages WHERE scene_view IS NOT NULL LIMIT 1")
    ) or any(
        message.get("scene_view") is not None
        for snapshot in connection.scalars(sa.select(archives.c.snapshot))
        for message in snapshot["messages"]
    ):
        raise RuntimeError("Stored comment scene views must be retained")
    op.drop_column("comment_messages", "scene_view")
