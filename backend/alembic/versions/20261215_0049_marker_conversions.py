"""Persist private thread snapshots on raised anchors and conversion receipts."""

import sqlalchemy as sa

from alembic import op

revision = "20261215_0049"
down_revision = "20261215_0048"
branch_labels = None
depends_on = None


def start_schema_transaction() -> None:
    if op.get_context().dialect.name == "sqlite":
        op.execute("UPDATE projects SET revision = revision WHERE 0")


def upgrade() -> None:
    start_schema_transaction()
    op.create_table(
        "archived_comment_threads",
        sa.Column(
            "anchor_id",
            sa.Text(),
            sa.ForeignKey("anchors.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column(
            "scene_object_id", sa.Text(), sa.ForeignKey("scene_objects.id", ondelete="SET NULL")
        ),
        sa.Column("snapshot", sa.JSON(), nullable=False),
    )
    op.create_index(
        "ix_archived_comment_threads_scene_object_id",
        "archived_comment_threads",
        ["scene_object_id"],
    )
    op.create_table(
        "marker_conversions",
        sa.Column(
            "project_id",
            sa.Text(),
            sa.ForeignKey("projects.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("client_conversion_id", sa.Text(), primary_key=True),
        sa.Column("payload_hash", sa.Text(), nullable=False),
        sa.Column("expected_revision", sa.Integer(), nullable=False),
    )


def downgrade() -> None:
    start_schema_transaction()
    if op.get_bind().execute(sa.text("SELECT 1 FROM archived_comment_threads LIMIT 1")).scalar():
        raise RuntimeError("Restore raised comment threads before downgrading marker conversion")
    if op.get_bind().execute(sa.text("SELECT 1 FROM marker_conversions LIMIT 1")).scalar():
        raise RuntimeError(
            "Conversion receipts must be retained; migration 0049 cannot be downgraded after use"
        )
    op.drop_table("marker_conversions")
    op.drop_table("archived_comment_threads")
