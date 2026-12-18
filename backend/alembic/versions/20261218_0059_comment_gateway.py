"""Bind committed comment pins to one canonical Hermes conversation."""

import sqlalchemy as sa

from alembic import op

revision = "20261218_0059"
down_revision = "20261218_0058"
branch_labels = None
depends_on = None


def upgrade() -> None:
    if op.get_context().dialect.name == "sqlite":
        op.execute("UPDATE projects SET revision = revision WHERE 0")
    op.create_table(
        "comment_gateway_threads",
        sa.Column(
            "pin_id",
            sa.Text(),
            sa.ForeignKey("comment_pins.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column(
            "project_id",
            sa.Text(),
            sa.ForeignKey("projects.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("publisher_username", sa.Text(), nullable=False),
        sa.Column("destination", sa.Text(), nullable=False),
        sa.Column("handle", sa.Text(), nullable=True),
        sa.Column("cursor", sa.Text(), nullable=True),
        sa.Column("next_poll_ms", sa.BigInteger(), nullable=False),
    )
    op.create_index(
        "ix_comment_gateway_threads_due", "comment_gateway_threads", ["next_poll_ms", "pin_id"]
    )
    op.add_column("comment_messages", sa.Column("gateway_origin", sa.Text(), nullable=True))
    op.add_column("comment_messages", sa.Column("gateway_order", sa.BigInteger(), nullable=True))
    op.add_column(
        "comment_messages",
        sa.Column("gateway_started", sa.Boolean(), server_default=sa.false(), nullable=False),
    )
    op.create_index(
        "ux_comment_messages_gateway_origin",
        "comment_messages",
        ["pin_id", "gateway_origin"],
        unique=True,
    )


def downgrade() -> None:
    if op.get_context().dialect.name == "sqlite":
        op.execute("UPDATE projects SET revision = revision WHERE 0")
    # Never present v4 comments to an older Runs worker. Drop only the Hermes
    # display copies with their identity schema, not locally committed comments.
    # Otherwise a re-upgrade could reflect the same canonical row a second time.
    op.execute("DELETE FROM comment_event_outbox WHERE version = 4")
    op.execute(
        "DELETE FROM comment_messages WHERE gateway_origin LIKE 'user:%' "
        "OR gateway_origin LIKE 'assistant:%'"
    )
    op.drop_index("ux_comment_messages_gateway_origin", table_name="comment_messages")
    op.drop_column("comment_messages", "gateway_started")
    op.drop_column("comment_messages", "gateway_order")
    op.drop_column("comment_messages", "gateway_origin")
    op.drop_table("comment_gateway_threads")
