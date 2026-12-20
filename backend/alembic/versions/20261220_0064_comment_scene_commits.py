"""Store ordered reversible scene commits for comment threads."""

import sqlalchemy as sa

from alembic import op

revision = "20261220_0064"
down_revision = "20261220_0063"
branch_labels = None
depends_on = None


def _writer():
    bind = op.get_bind()
    if bind.dialect.name == "sqlite" and not op.get_context().as_sql:
        # Begin a physical SQLite transaction before DDL in legacy driver mode.
        bind.exec_driver_sql("UPDATE projects SET revision = revision WHERE 0")
    return bind


def upgrade() -> None:
    _writer()
    op.create_index(
        "uq_comment_messages_pin_id_id", "comment_messages", ["pin_id", "id"], unique=True
    )
    op.create_table(
        "comment_scene_commits",
        sa.Column("id", sa.Text(), primary_key=True),
        sa.Column(
            "pin_id",
            sa.Text(),
            sa.ForeignKey("comment_pins.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("message_id", sa.Text(), nullable=False),
        sa.Column("published_revision", sa.Integer(), nullable=False),
        sa.Column("forward", sa.JSON(), nullable=False),
        sa.Column("inverse", sa.JSON(), nullable=False),
        sa.UniqueConstraint("pin_id", "published_revision", name="uq_comment_scene_commit_order"),
        sa.UniqueConstraint("message_id", name="uq_comment_scene_commit_message"),
        sa.ForeignKeyConstraint(
            ["pin_id", "message_id"],
            ["comment_messages.pin_id", "comment_messages.id"],
            name="fk_comment_scene_commit_thread_message",
            deferrable=True,
            initially="DEFERRED",
        ),
    )


def downgrade() -> None:
    if _writer().scalar(sa.text("SELECT 1 FROM comment_scene_commits LIMIT 1")):
        raise RuntimeError("Cannot downgrade with retained comment scene commit history")
    op.drop_table("comment_scene_commits")
    op.drop_index("uq_comment_messages_pin_id_id", table_name="comment_messages")
