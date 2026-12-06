"""Store the history of each job draft conversation."""

import sqlalchemy as sa

from alembic import op
from camera_path.persistence.migration_schema import ensure_index, ensure_table

revision = "20261205_0030"
down_revision = "20261205_0029"
branch_labels = None
depends_on = None


def upgrade():
    ensure_table(
        "job_chat_turns",
        sa.Column("sequence", sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column(
            "job_id", sa.Text(), sa.ForeignKey("jobs.id", ondelete="CASCADE"), nullable=False
        ),
        sa.Column("id", sa.Text(), nullable=False),
        sa.Column("message", sa.Text(), nullable=False),
        sa.Column("answer", sa.Text(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.UniqueConstraint("job_id", "id", name="uq_job_chat_turn"),
    )
    ensure_index("ix_job_chat_turn_order", "job_chat_turns", ["job_id", "sequence"])


def downgrade():
    op.drop_table("job_chat_turns")
