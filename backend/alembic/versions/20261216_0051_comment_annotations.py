"""Persist private Library screenshot ownership and per-message replay data."""

import sqlalchemy as sa

from alembic import op

revision = "20261216_0051"
down_revision = "20261216_0050"
branch_labels = None
depends_on = None


def _begin() -> None:
    connection = op.get_bind()
    if connection.dialect.name == "sqlite":
        connection.exec_driver_sql("UPDATE projects SET revision = revision WHERE 0")


def upgrade() -> None:
    _begin()
    op.create_table(
        "comment_annotations",
        sa.Column("asset_id", sa.Text(), primary_key=True),
        sa.Column("project_id", sa.Text(), nullable=True),
        sa.Column("pin_id", sa.Text(), nullable=False),
        sa.Column("message_id", sa.Text(), nullable=False),
        sa.Column("replay", sa.JSON(), nullable=False),
        sa.ForeignKeyConstraint(["asset_id"], ["library_assets.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["project_id"], ["projects.id"], ondelete="SET NULL"),
        sa.UniqueConstraint(
            "project_id", "pin_id", "message_id", name="uq_comment_annotation_scope"
        ),
    )
    op.create_index("ix_comment_annotations_project_id", "comment_annotations", ["project_id"])


def downgrade() -> None:
    _begin()
    # The preceding server would treat a remaining screenshot as public Library content.
    bind = op.get_bind()
    if bind.exec_driver_sql("SELECT 1 FROM comment_annotations LIMIT 1").first():
        raise RuntimeError("Cannot downgrade while private comment annotation assets exist")
    op.drop_table("comment_annotations")
