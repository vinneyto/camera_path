"""Persist world-space distance measurement endpoints and optional tint."""

import sqlalchemy as sa

from alembic import op

revision = "20261222_0066"
down_revision = "20261221_0065"
branch_labels = None
depends_on = None


def _begin() -> sa.Connection:
    bind = op.get_bind()
    if bind.dialect.name == "sqlite":
        # As in 0065, start a real SQLite write transaction so DDL and the
        # Alembic stamp roll back together, without changing any project row.
        bind.exec_driver_sql("UPDATE projects SET revision = revision WHERE 0")
    return bind


def upgrade() -> None:
    _begin()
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
    # Acquire the writer lock before checking emptiness, not just before DDL.
    bind = _begin()
    if bind.execute(sa.text("SELECT 1 FROM distance_measurements LIMIT 1")).first():
        raise RuntimeError("Remove distance measurements before downgrading this revision")
    op.drop_index("ix_distance_measurements_project_id", table_name="distance_measurements")
    op.drop_table("distance_measurements")
