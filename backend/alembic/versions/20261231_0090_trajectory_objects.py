"""Store independent project trajectory geometry."""

import sqlalchemy as sa

from alembic import op

revision = "20261231_0090_trajectory_objects"
down_revision = "20261230_0089_merge_touch_history"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("projects", sa.Column("trajectory_objects", sa.JSON(), nullable=True))


def downgrade() -> None:
    connection = op.get_bind()
    if connection.execute(
        sa.text(
            "SELECT 1 FROM projects WHERE trajectory_objects IS NOT NULL "
            "AND trajectory_objects != '[]' LIMIT 1"
        )
    ).first():
        raise RuntimeError("Cannot downgrade with saved trajectory objects")
    op.drop_column("projects", "trajectory_objects")
