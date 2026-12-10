"""Store world-space comment pins independently of camera anchors."""

import sqlalchemy as sa

from alembic import op

revision = "20261210_0044"
down_revision = "20261210_0043"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "comment_pins",
        sa.Column("id", sa.Text(), primary_key=True),
        sa.Column(
            "project_id",
            sa.Text(),
            sa.ForeignKey("projects.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("position_x", sa.Float(), nullable=False),
        sa.Column("position_y", sa.Float(), nullable=False),
        sa.Column("position_z", sa.Float(), nullable=False),
        sa.Column("text", sa.Text(), nullable=False),
    )
    op.create_index("ix_comment_pins_project_id", "comment_pins", ["project_id"])


def downgrade() -> None:
    op.drop_index("ix_comment_pins_project_id", table_name="comment_pins")
    op.drop_table("comment_pins")
