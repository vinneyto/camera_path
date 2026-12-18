"""Keep a possibly in-flight Gateway submit ordered across API restarts."""

import sqlalchemy as sa

from alembic import op

revision = "20261219_0060"
down_revision = "20261218_0059"
branch_labels = None
depends_on = None


def upgrade() -> None:
    if op.get_context().dialect.name == "sqlite":
        op.execute("UPDATE projects SET revision = revision WHERE 0")
    op.add_column(
        "comment_event_outbox",
        sa.Column(
            "gateway_submit_pending", sa.Boolean(), server_default=sa.false(), nullable=False
        ),
    )
    # A previous build did not distinguish bind attempts from actual submits. If an attempted
    # event had a handle and no ACK, conservatively wait for proof instead of assuming it was dead.
    op.execute(
        "UPDATE comment_event_outbox SET gateway_submit_pending = TRUE "
        "WHERE version = 4 AND attempts > 0 AND delivered_at_ms IS NULL AND EXISTS ("
        "SELECT 1 FROM comment_gateway_threads b WHERE b.pin_id = comment_event_outbox.pin_id "
        "AND b.project_id = comment_event_outbox.project_id "
        "AND b.publisher_username = comment_event_outbox.publisher_username "
        "AND b.destination = comment_event_outbox.hermes_destination AND b.handle IS NOT NULL)"
    )


def downgrade() -> None:
    if op.get_context().dialect.name == "sqlite":
        op.execute("UPDATE projects SET revision = revision WHERE 0")
    # The preceding version cannot safely dispatch across a live fence.
    pending = op.get_bind().scalar(
        sa.text(
            "SELECT 1 FROM comment_event_outbox WHERE version = 4 AND gateway_submit_pending "
            "AND delivered_at_ms IS NULL LIMIT 1"
        )
    )
    if pending:
        raise RuntimeError("Resolve pending Gateway submissions before dropping their fences")
    op.drop_column("comment_event_outbox", "gateway_submit_pending")
