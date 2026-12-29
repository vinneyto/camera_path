"""Persist the playhead time at which a spatial comment was placed."""

import sqlalchemy as sa

from alembic import op

revision = "20261230_0085_comment_timeline_time"
down_revision = "20261228_0084_project_timeline"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("comment_pins", sa.Column("elapsed_seconds", sa.Float(), nullable=True))


def downgrade() -> None:
    with op.batch_alter_table("comment_pins") as table:
        table.drop_column("elapsed_seconds")
