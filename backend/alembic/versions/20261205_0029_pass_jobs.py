"""Add declarative pass jobs and reset legacy job history."""

from datetime import UTC, datetime

import sqlalchemy as sa

from alembic import op

revision = "20261205_0029"
down_revision = "20261122_0028"
branch_labels = None
depends_on = None

LEGACY_STATUSES = "'draft','queued','running','succeeded','failed','cancelled'"
LEGACY_FINISHED = "'succeeded','failed','cancelled'"
LEGACY_OPEN = "'draft','queued','running'"


def _fail_interrupted_pipelines(connection, jobs):
    pipelines = sa.table(
        "command_pipelines",
        sa.column("id", sa.Text),
        sa.column("status", sa.Text),
        sa.column("steps", sa.JSON),
        sa.column("version", sa.Integer),
        sa.column("updated_at", sa.DateTime(timezone=True)),
        sa.column("lease_owner", sa.Text),
        sa.column("lease_until", sa.Float),
    )
    old_receipts = connection.execute(
        sa.select(jobs.c.id, jobs.c.request_key).where(jobs.c.definition.is_(None))
    ).all()
    old_ids = {row.id for row in old_receipts}
    old_keys = {row.request_key for row in old_receipts if row.request_key}
    if not old_ids:
        return
    now = datetime.now(UTC)
    active = connection.execute(
        sa.select(pipelines).where(pipelines.c.status.in_(("running", "queued")))
    ).all()
    for pipeline in active:
        for step in pipeline.steps:
            if step["status"] in ("succeeded", "failed"):
                continue
            if (
                step.get("job_id") not in old_ids
                and f"pipeline:{pipeline.id}:{step['id']}" not in old_keys
            ):
                continue
            step.update(
                status="failed",
                phase=None,
                completed_at=now.isoformat(),
                error={
                    "code": "legacy_job_removed",
                    "message": "Job history was reset during the pass API migration.",
                },
            )
            step.pop("job_id", None)
            connection.execute(
                pipelines.update()
                .where(pipelines.c.id == pipeline.id)
                .values(
                    steps=pipeline.steps,
                    status="failed",
                    updated_at=now,
                    version=pipeline.version + 1,
                    lease_owner=None,
                    lease_until=0,
                )
            )
            break


def upgrade():
    connection = op.get_bind()
    columns = {column["name"] for column in sa.inspect(connection).get_columns("jobs")}
    if "definition" not in columns:
        with op.batch_alter_table("jobs") as batch:
            batch.add_column(sa.Column("definition", sa.JSON(none_as_null=True)))
            batch.drop_constraint("ck_jobs_status", type_="check")
            batch.drop_constraint("ck_jobs_completion", type_="check")
            batch.create_check_constraint(
                "ck_jobs_status", f"status IN ({LEGACY_STATUSES},'stopped','stopping')"
            )
            batch.create_check_constraint(
                "ck_jobs_completion",
                f"(status IN ({LEGACY_FINISHED},'stopped') AND completed_at IS NOT NULL) OR "
                f"(status IN ({LEGACY_OPEN},'stopping') AND completed_at IS NULL)",
            )
            batch.create_check_constraint(
                "ck_jobs_pass_definition",
                "definition IS NULL OR (type IS NULL AND input IS NULL AND execution IS NOT NULL)",
            )

    jobs = sa.table(
        "jobs",
        sa.column("id"),
        sa.column("request_key"),
        sa.column("definition", sa.JSON),
    )
    old_ids = sa.select(jobs.c.id).where(jobs.c.definition.is_(None))
    assets = sa.table("library_assets", sa.column("job_id"), sa.column("job_position"))
    # Detach library items before deleting their job rows. Files and scenes retain their IDs.
    connection.execute(
        assets.update().where(assets.c.job_id.in_(old_ids)).values(job_id=None, job_position=None)
    )
    _fail_interrupted_pipelines(connection, jobs)
    for table in ("inference_uploads", "inference_attempts"):
        records = sa.table(table, sa.column("job_id"))
        connection.execute(records.delete().where(records.c.job_id.in_(old_ids)))
    connection.execute(jobs.delete().where(jobs.c.definition.is_(None)))


def downgrade():
    if op.get_bind().scalar(sa.text("SELECT 1 FROM jobs WHERE definition IS NOT NULL LIMIT 1")):
        raise RuntimeError("Pass job history must be backed up and removed before downgrading.")
    with op.batch_alter_table("jobs") as batch:
        batch.drop_constraint("ck_jobs_pass_definition", type_="check")
        batch.drop_constraint("ck_jobs_completion", type_="check")
        batch.drop_constraint("ck_jobs_status", type_="check")
        batch.drop_column("definition")
        batch.create_check_constraint("ck_jobs_status", f"status IN ({LEGACY_STATUSES})")
        batch.create_check_constraint(
            "ck_jobs_completion",
            f"(status IN ({LEGACY_FINISHED}) AND completed_at IS NOT NULL) OR "
            f"(status IN ({LEGACY_OPEN}) AND completed_at IS NULL)",
        )
