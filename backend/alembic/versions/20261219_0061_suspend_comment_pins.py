"""Keep the original comment and its Gateway state while its marker is raised."""

import sqlalchemy as sa

from alembic import op

revision = "20261219_0061"
down_revision = "20261219_0060"
branch_labels = None
depends_on = None


def upgrade() -> None:
    if op.get_context().dialect.name == "sqlite":
        op.execute("UPDATE projects SET revision = revision WHERE 0")
    # Add the nullable foreign key inline: SQLite cannot add a separate FK with ALTER TABLE,
    # and rebuilding comment_pins would cascade its children while foreign keys are enabled.
    op.execute(
        "ALTER TABLE comment_pins ADD COLUMN suspended_by_anchor_id TEXT "
        "REFERENCES archived_comment_threads(anchor_id) ON DELETE CASCADE"
    )
    op.add_column(
        "comment_pins", sa.Column("marker_epoch", sa.Integer(), server_default="0", nullable=False)
    )


def downgrade() -> None:
    if op.get_context().dialect.name == "sqlite":
        op.execute("UPDATE projects SET revision = revision WHERE 0")
    suspended = op.get_bind().scalar(
        sa.text("SELECT 1 FROM comment_pins WHERE suspended_by_anchor_id IS NOT NULL LIMIT 1")
    )
    if suspended:
        raise RuntimeError("Restore suspended comments before dropping their Gateway lifecycle")
    op.drop_column("comment_pins", "marker_epoch")
    op.drop_column("comment_pins", "suspended_by_anchor_id")
