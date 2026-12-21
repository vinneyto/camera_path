"""Store a single reviewable scene proposal or apply receipt per comment pin."""

import sqlalchemy as sa

from alembic import op

revision = "20261221_0064"
down_revision = "20261220_0063"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "comment_scene_diffs",
        sa.Column(
            "pin_id",
            sa.Text(),
            sa.ForeignKey("comment_pins.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("revision", sa.Integer(), nullable=False),
        sa.Column("operations", sa.JSON(), nullable=False),
        sa.Column("reviewed_scene_revision", sa.Integer()),
        sa.Column("applied_scene_revision", sa.Integer()),
        sa.CheckConstraint("revision > 0", name="ck_comment_scene_diff_revision"),
        sa.CheckConstraint(
            "(reviewed_scene_revision IS NULL AND applied_scene_revision IS NULL) OR "
            "(reviewed_scene_revision IS NOT NULL AND applied_scene_revision IS NOT NULL AND "
            "reviewed_scene_revision >= 0 AND "
            "applied_scene_revision = reviewed_scene_revision + 1)",
            name="ck_comment_scene_diff_receipt",
        ),
    )


def downgrade() -> None:
    if op.get_bind().execute(sa.text("SELECT 1 FROM comment_scene_diffs LIMIT 1")).first():
        raise RuntimeError("Cannot downgrade with saved comment scene drafts or applied receipts")
    op.drop_table("comment_scene_diffs")
