"""Link global jobs to originating project chat messages."""

import sqlalchemy as sa

from alembic import op
from camera_path.persistence.migration_schema import ensure_index, ensure_table

revision = "20261206_0033"
down_revision = "20261206_0032"
branch_labels = None
depends_on = None


def upgrade():
    ensure_table(
        "chat_jobs",
        sa.Column(
            "job_id", sa.Text, sa.ForeignKey("jobs.id", ondelete="CASCADE"), primary_key=True
        ),
        sa.Column(
            "message_id",
            sa.Text,
            sa.ForeignKey("chat_messages.id", ondelete="CASCADE"),
            nullable=False,
        ),
    )
    ensure_index("ix_chat_jobs_message_id", "chat_jobs", ["message_id"])
    op.execute(
        """
        INSERT OR IGNORE INTO chat_jobs (job_id, message_id)
        SELECT jobs.id, chat_messages.id
        FROM command_pipelines
        JOIN chat_messages
            ON chat_messages.id = command_pipelines.message_id
            AND chat_messages.project_id = command_pipelines.project_id
        JOIN json_each(command_pipelines.steps) AS step
        JOIN jobs ON jobs.id = json_extract(step.value, '$.job_id')
        ORDER BY command_pipelines.created_at, command_pipelines.id, step.key
        """
    )


def downgrade():
    op.drop_table("chat_jobs")
