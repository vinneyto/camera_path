"""Track cleared chats and claim Hermes turns before dispatch."""

import sqlalchemy as sa

from alembic import op
from camera_path.persistence.migration_schema import ensure_table

revision = "20261209_0042"
down_revision = "20261209_0041"
branch_labels = None
depends_on = None


def upgrade() -> None:
    offline = op.get_context().as_sql
    if offline or "chat_generation" not in {
        column["name"] for column in sa.inspect(op.get_bind()).get_columns("projects")
    }:
        op.add_column(
            "projects",
            sa.Column("chat_generation", sa.Integer(), nullable=False, server_default="0"),
        )
    ensure_table(
        "hermes_chat_turns",
        sa.Column(
            "project_id",
            sa.Text(),
            sa.ForeignKey("projects.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("message_id", sa.Text(), primary_key=True),
        sa.Column("generation", sa.Integer(), nullable=False),
        sa.Column("reply_id", sa.Text(), nullable=False, unique=True),
    )


def downgrade() -> None:
    op.drop_table("hermes_chat_turns")
    op.drop_column("projects", "chat_generation")
