"""Persist world-space distance measurement endpoints and optional tint."""

import sqlalchemy as sa

from alembic import op

revision = "20261222_0066"
down_revision = "20261221_0065"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "distance_measurements",
        sa.Column("id", sa.Text(), primary_key=True),
        sa.Column("project_id", sa.Text(), nullable=False),
        *(
            sa.Column(f"{end}_{axis}", sa.Float(), nullable=False)
            for end in ("start", "end")
            for axis in "xyz"
        ),
        sa.Column("tint", sa.Text(), nullable=True),
        sa.ForeignKeyConstraint(["project_id"], ["projects.id"], ondelete="CASCADE"),
    )
    op.create_index("ix_distance_measurements_project_id", "distance_measurements", ["project_id"])


def downgrade() -> None:
    if op.get_bind().execute(sa.text("SELECT 1 FROM distance_measurements LIMIT 1")).first():
        raise RuntimeError("Remove distance measurements before downgrading this revision")
    op.drop_index("ix_distance_measurements_project_id", table_name="distance_measurements")
    op.drop_table("distance_measurements")
