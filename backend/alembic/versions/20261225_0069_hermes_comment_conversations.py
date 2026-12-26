"""Mark eligible conversation input and own one turn per comment pin."""

import sqlalchemy as sa

from alembic import op

revision = "20261225_0069"
down_revision = "20261222_0068"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    if bind.dialect.name == "sqlite":
        # SQLite's legacy driver does not start a transaction for DDL alone.
        bind.exec_driver_sql("UPDATE projects SET revision = revision WHERE 0")
    op.add_column(
        "comment_messages", sa.Column("version", sa.Integer(), nullable=False, server_default="1")
    )
    op.add_column(
        "comment_messages",
        sa.Column("hermes_pending", sa.Boolean(), nullable=False, server_default=sa.false()),
    )
    op.add_column("comment_messages", sa.Column("hermes_reply_to_sequence", sa.Integer()))
    op.add_column("comment_pins", sa.Column("hermes_turn_message_id", sa.Text()))
    op.create_index(
        "ix_comment_messages_hermes_pending",
        "comment_messages",
        ["sequence"],
        sqlite_where=sa.text("hermes_pending IS 1"),
        postgresql_where=sa.text("hermes_pending IS TRUE"),
    )


def downgrade() -> None:
    # Released comments, statuses and manual proposals are not automation state.
    op.drop_index("ix_comment_messages_hermes_pending", table_name="comment_messages")
    op.drop_column("comment_pins", "hermes_turn_message_id")
    op.drop_column("comment_messages", "hermes_reply_to_sequence")
    op.drop_column("comment_messages", "hermes_pending")
    op.drop_column("comment_messages", "version")
