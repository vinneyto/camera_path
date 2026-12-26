"""Persist scoped tool activity and immutable conversation proposal versions."""

import sqlalchemy as sa

from alembic import op

revision = "20261225_0070"
down_revision = "20261225_0069"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    if bind.dialect.name == "sqlite":
        bind.exec_driver_sql("UPDATE projects SET revision = revision WHERE 0")
    op.add_column("scene_objects", sa.Column("incarnation", sa.Text()))
    op.execute("UPDATE scene_objects SET incarnation = id")
    op.create_table(
        "comment_tool_activities",
        sa.Column(
            "message_id",
            sa.Text(),
            sa.ForeignKey("comment_messages.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("turn_message_id", sa.Text(), nullable=False),
        sa.Column("turn_message_version", sa.Integer(), nullable=False),
        sa.Column("tool", sa.Text(), nullable=False),
        sa.Column("state", sa.Text(), nullable=False),
        sa.Column("finished_at", sa.BigInteger()),
        sa.CheckConstraint(
            "tool IN ('read_scene', 'create_proposal')", name="ck_comment_tool_name"
        ),
        sa.CheckConstraint(
            "(state = 'started' AND finished_at IS NULL) OR "
            "(state IN ('succeeded', 'failed') AND finished_at IS NOT NULL)",
            name="ck_comment_tool_outcome",
        ),
    )
    op.create_table(
        "comment_proposal_versions",
        sa.Column(
            "version_id",
            sa.Text(),
            sa.ForeignKey("comment_tool_activities.message_id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column(
            "pin_id",
            sa.Text(),
            sa.ForeignKey("comment_pins.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("turn_message_id", sa.Text(), nullable=False),
        sa.Column("number", sa.Integer(), nullable=False),
        sa.Column("base_scene_revision", sa.Integer(), nullable=False),
        sa.Column("operations", sa.JSON(), nullable=False),
        sa.Column("asset_files", sa.JSON(), nullable=False),
        sa.Column("dependency_fingerprint", sa.Text(), nullable=False),
        sa.Column("summary", sa.Text(), nullable=False),
        sa.UniqueConstraint("pin_id", "number", name="uq_comment_proposal_number"),
        sa.UniqueConstraint("pin_id", "turn_message_id", name="uq_comment_proposal_turn"),
        sa.CheckConstraint("number > 0", name="ck_comment_proposal_number"),
    )
    op.create_table(
        "comment_proposal_applies",
        sa.Column(
            "version_id",
            sa.Text(),
            sa.ForeignKey("comment_proposal_versions.version_id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("applied_scene_revision", sa.Integer(), nullable=False),
    )


def downgrade() -> None:
    bind = op.get_bind()
    if bind.dialect.name == "sqlite":
        bind.exec_driver_sql("UPDATE projects SET revision = revision WHERE 0")
    if bind.exec_driver_sql("SELECT 1 FROM comment_tool_activities LIMIT 1").first():
        raise RuntimeError("Refusing to discard saved comment tool and proposal history")
    op.drop_table("comment_proposal_applies")
    op.drop_table("comment_proposal_versions")
    op.drop_table("comment_tool_activities")
    op.drop_column("scene_objects", "incarnation")
