"""Persist a single project reference per comment message."""

import sqlalchemy as sa

from alembic import op

revision = "20261222_0068"
down_revision = "20261222_0067"
branch_labels = None
depends_on = None


def _begin() -> sa.Connection:
    bind = op.get_bind()
    if bind.dialect.name == "sqlite":
        # Cover the DDL and Alembic stamp with one physical transaction.
        bind.exec_driver_sql("UPDATE projects SET revision = revision WHERE 0")
    return bind


def upgrade() -> None:
    _begin()
    op.create_table(
        "comment_project_links",
        sa.Column("message_id", sa.Text(), primary_key=True),
        sa.Column("project_id", sa.Text(), nullable=False),
        sa.ForeignKeyConstraint(["message_id"], ["comment_messages.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["project_id"], ["projects.id"], ondelete="CASCADE"),
    )
    op.create_index("ix_comment_project_links_project_id", "comment_project_links", ["project_id"])


def downgrade() -> None:
    bind = _begin()
    if bind.execute(sa.text("SELECT 1 FROM comment_project_links LIMIT 1")).first():
        raise RuntimeError("Remove saved comment project links before downgrading this revision")
    op.drop_index("ix_comment_project_links_project_id", table_name="comment_project_links")
    op.drop_table("comment_project_links")
