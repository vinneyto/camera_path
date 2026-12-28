"""Persist standalone text labels scoped to a project."""

import sqlalchemy as sa

from alembic import op

revision = "20261228_0072"
down_revision = "20261226_0071"
branch_labels = None
depends_on = None


def _begin() -> sa.Connection:
    bind = op.get_bind()
    if bind.dialect.name == "sqlite":
        # Cover DDL and the Alembic stamp with one physical writer transaction.
        bind.exec_driver_sql("UPDATE projects SET revision = revision WHERE 0")
    return bind


def upgrade() -> None:
    _begin()
    op.create_table(
        "scene_text_labels",
        sa.Column("id", sa.Text(), primary_key=True),
        sa.Column("project_id", sa.Text(), nullable=False),
        sa.Column("position", sa.JSON(), nullable=False),
        sa.Column("text", sa.Text(), nullable=False),
        sa.Column("line_mode", sa.Text(), nullable=False),
        sa.Column("format", sa.Text(), nullable=False),
        sa.Column("width_px", sa.Integer(), nullable=True),
        sa.Column("max_height_px", sa.Integer(), nullable=True),
        sa.ForeignKeyConstraint(["project_id"], ["projects.id"], ondelete="CASCADE"),
    )
    op.create_index("ix_scene_text_labels_project_id", "scene_text_labels", ["project_id"])


def downgrade() -> None:
    bind = _begin()
    if bind.exec_driver_sql("SELECT 1 FROM scene_text_labels LIMIT 1").first():
        raise RuntimeError("Remove scene text labels before downgrading this revision")
    op.drop_index("ix_scene_text_labels_project_id", table_name="scene_text_labels")
    op.drop_table("scene_text_labels")
