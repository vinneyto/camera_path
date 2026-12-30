"""Persist undo and redo entries by project and editor."""

import sqlalchemy as sa

from alembic import op

revision = "20261230_0087_scene_history"
down_revision = "20261230_0085_comment_timeline_time"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # Existing rows start with an identity distinct from any future placement.
    # The nullable column keeps old writers compatible; replay fails closed on
    # rows written without an incarnation by such a writer.
    op.add_column("scene_objects", sa.Column("incarnation", sa.Text()))
    op.execute("UPDATE scene_objects SET incarnation = 'legacy:' || id")
    op.create_table(
        "scene_edit_history",
        sa.Column(
            "project_id",
            sa.Text(),
            sa.ForeignKey("projects.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("user_id", sa.Text(), primary_key=True),
        sa.Column("revision", sa.Integer(), primary_key=True),
        sa.Column("label", sa.Text(), nullable=False),
        sa.Column("undone", sa.Boolean(), server_default=sa.false(), nullable=False),
        sa.Column("operations", sa.JSON(), nullable=False),
    )


def downgrade() -> None:
    op.drop_table("scene_edit_history")
    op.drop_column("scene_objects", "incarnation")
