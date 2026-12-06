"""Remove library imports and scene mutations from job definitions."""

from datetime import UTC, datetime

import sqlalchemy as sa

from alembic import op

revision = "20261206_0031"
down_revision = "20261205_0030"
branch_labels = None
depends_on = None

RETIRED = {"publish_image", "replace_anchor_with_asset"}
ACTIVE = {"queued", "running", "stopping"}


def upgrade():
    connection = op.get_bind()
    jobs = sa.table(
        "jobs",
        sa.column("id", sa.Text),
        sa.column("status", sa.Text),
        sa.column("definition", sa.JSON),
        sa.column("execution", sa.JSON),
        sa.column("completed_at", sa.DateTime(timezone=True)),
    )
    attempts = sa.table(
        "inference_attempts",
        sa.column("job_id", sa.Text),
        sa.column("state", sa.Text),
    )
    now = datetime.now(UTC)
    definitions = connection.execute(sa.select(jobs).where(jobs.c.definition.is_not(None)))
    for job in definitions:
        definition = job.definition
        retired = {item["id"] for item in definition["passes"] if item["type"] in RETIRED}
        if not retired:
            continue

        execution = job.execution
        retained = [item for item in definition["passes"] if item["id"] not in retired]
        for item in retained:
            source = item["input"].get("image", {}).get("$ref")
            if source is None:
                continue
            pass_id, output = source.split(".")
            if pass_id in retired:
                assets = execution.get("asset_bindings", {}).get(pass_id, {}).get(output, [])
                if len(assets) == 1:
                    item["input"]["image"] = {
                        key: value for key, value in assets[0].items() if value is not None
                    }

        values = {"definition": {**definition, "passes": retained}}
        states = execution["passes"]
        unfinished = any(states[pass_id]["status"] != "succeeded" for pass_id in retired)
        if job.status in ACTIVE and (unfinished or not retained):
            # Preserve completed results without silently skipping a planned operation.
            for pass_id, state in states.items():
                if state["status"] == "running":
                    states[pass_id] = {"status": "pending"}
            values.update(status="stopped", completed_at=now, execution=execution)
            connection.execute(
                attempts.update()
                .where(attempts.c.job_id == job.id, attempts.c.state == "active")
                .values(state="stopped")
            )
        connection.execute(jobs.update().where(jobs.c.id == job.id).values(**values))


def downgrade():
    # The previous application version also understands the remaining pass types.
    pass
