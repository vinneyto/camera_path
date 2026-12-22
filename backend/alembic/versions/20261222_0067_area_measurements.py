"""Persist planar area measurement rings, tint and server-derived geometry."""

import sqlalchemy as sa

from alembic import op

revision = "20261222_0067"
down_revision = "20261222_0066"
branch_labels = None
depends_on = None


def _begin() -> sa.Connection:
    bind = op.get_bind()
    if bind.dialect.name == "sqlite":
        # A no-op write starts a physical SQLite transaction, covering both DDL
        # and the Alembic stamp without changing the existing project state.
        bind.exec_driver_sql("UPDATE projects SET revision = revision WHERE 0")
    return bind


def upgrade() -> None:
    _begin()
    op.create_table(
        "area_measurements",
        sa.Column("id", sa.Text(), primary_key=True),
        sa.Column("project_id", sa.Text(), nullable=False),
        sa.Column("vertices", sa.JSON(), nullable=False),
        sa.Column("tint", sa.Text(), nullable=True),
        sa.Column("triangles", sa.JSON(), nullable=False),
        sa.Column("area_world_sq", sa.Float(), nullable=False),
        sa.Column("anchor", sa.JSON(), nullable=False),
        sa.ForeignKeyConstraint(["project_id"], ["projects.id"], ondelete="CASCADE"),
    )
    op.create_index("ix_area_measurements_project_id", "area_measurements", ["project_id"])


def downgrade() -> None:
    bind = _begin()  # Exclude writers before checking whether the table is empty.
    if bind.execute(sa.text("SELECT 1 FROM area_measurements LIMIT 1")).first():
        raise RuntimeError("Remove area measurements before downgrading this revision")
    op.drop_index("ix_area_measurements_project_id", table_name="area_measurements")
    op.drop_table("area_measurements")
