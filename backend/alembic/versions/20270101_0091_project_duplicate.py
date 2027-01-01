"""Durable, actor-scoped receipts for copying saved projects."""

import sqlalchemy as sa

from alembic import op

revision = "20270101_0091_project_duplicate"
down_revision = "20261231_0090_trajectory_objects"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # SQLite's legacy transaction mode does not start a transaction for DDL.
    op.get_bind().exec_driver_sql("UPDATE projects SET revision = revision WHERE 0")
    op.create_table(
        "project_duplicate_receipts",
        sa.Column("source_id", sa.Text(), primary_key=True),
        sa.Column("actor_id", sa.Text(), primary_key=True),
        sa.Column("request_id", sa.Text(), primary_key=True),
        sa.Column("source_revision", sa.Integer(), nullable=False),
        sa.Column("requested_name", sa.Text()),
        sa.Column("copy_id", sa.Text()),
        sa.ForeignKeyConstraint(["source_id"], ["projects.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["copy_id"], ["projects.id"], ondelete="SET NULL"),
    )
    op.create_index(
        "ix_project_duplicate_receipts_copy_id", "project_duplicate_receipts", ["copy_id"]
    )


def downgrade() -> None:
    connection = op.get_bind()
    connection.exec_driver_sql("UPDATE projects SET revision = revision WHERE 0")
    if connection.exec_driver_sql("SELECT 1 FROM project_duplicate_receipts LIMIT 1").first():
        raise RuntimeError("Cannot downgrade while project duplication receipts are retained")
    op.drop_table("project_duplicate_receipts")
