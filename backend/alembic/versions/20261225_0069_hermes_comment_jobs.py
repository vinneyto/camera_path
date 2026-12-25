"""Durable graph-only Hermes comment jobs and monotonic message versions."""

import sqlalchemy as sa

from alembic import op

revision = "20261225_0069"
down_revision = "20261222_0068"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    if bind.dialect.name == "sqlite":
        # SQLite's legacy driver does not start a transaction for DDL alone.
        bind.exec_driver_sql("UPDATE projects SET revision = revision WHERE 0")
    op.add_column(
        "comment_messages", sa.Column("version", sa.Integer(), nullable=False, server_default="1")
    )
    op.add_column("comment_pins", sa.Column("hermes_job_id", sa.Text()))
    op.create_table(
        "hermes_comment_jobs",
        sa.Column("id", sa.Text(), primary_key=True),
        sa.Column(
            "project_id",
            sa.Text(),
            sa.ForeignKey("projects.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("pin_id", sa.Text(), nullable=False),
        sa.Column("message_id", sa.Text(), nullable=False, unique=True),
        sa.Column("message_version", sa.Integer(), nullable=False),
        sa.Column("author_id", sa.Text(), nullable=False),
        sa.Column("state", sa.Text(), nullable=False),
        sa.Column("admitted_at", sa.BigInteger(), nullable=False),
        sa.Column("started_at", sa.BigInteger()),
        sa.Column("finished_at", sa.BigInteger()),
        sa.CheckConstraint(
            "state IN ('queued', 'starting', 'running', 'published', 'saved', 'failed', "
            "'unsupported', 'ambiguous', 'stale')",
            name="ck_hermes_comment_job_state",
        ),
    )
    op.create_index(
        "ix_hermes_comment_job_dispatch", "hermes_comment_jobs", ["state", "admitted_at", "id"]
    )
    op.create_index("ix_hermes_comment_jobs_project_id", "hermes_comment_jobs", ["project_id"])


def downgrade() -> None:
    # Keep comment/proposal data; only internal automation state is retired.
    op.execute(
        "UPDATE comment_pins SET status = 'not_in_progress' "
        "WHERE hermes_job_id IS NOT NULL AND status = 'in_progress'"
    )
    op.drop_table("hermes_comment_jobs")
    op.drop_column("comment_pins", "hermes_job_id")
    op.drop_column("comment_messages", "version")
