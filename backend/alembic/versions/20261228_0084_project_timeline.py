"""Persist the project seconds timeline without rewriting legacy tracks."""

import sqlalchemy as sa

from alembic import op

revision = "20261228_0084_project_timeline"
down_revision = "20261228_0074"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "project_timelines",
        sa.Column(
            "project_id",
            sa.Text,
            sa.ForeignKey("projects.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("data", sa.JSON, nullable=False),
    )


def downgrade() -> None:
    bind = op.get_bind()
    bind.exec_driver_sql("UPDATE project_timelines SET project_id=project_id WHERE 0")
    if bind.scalar(sa.text("SELECT 1 FROM project_timelines LIMIT 1")):
        raise RuntimeError("Cannot downgrade while authored project timelines exist")
    op.drop_table("project_timelines")
