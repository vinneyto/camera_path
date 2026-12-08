"""Require an administrator-issued password for unfinished editor setup."""

import sqlalchemy as sa

from alembic import op
from camera_path.persistence.migration_schema import ensure_table

revision = "20261208_0039"
down_revision = "20261208_0038"
branch_labels = None
depends_on = None


def upgrade() -> None:
    ensure_table("editor_recreations", sa.Column("id", sa.Text(), primary_key=True))
    existing = (
        set()
        if op.get_context().as_sql
        else {column["name"] for column in sa.inspect(op.get_bind()).get_columns("editors")}
    )
    if "temporary_password_expires_at" not in existing:
        op.add_column("editors", sa.Column("temporary_password_expires_at", sa.Integer()))
        # Older pending accounts were created with an undisclosed password.
        op.execute(
            "UPDATE editors SET temporary_password_expires_at = 0 WHERE id IN "
            "(SELECT editor_id FROM editor_password_setups)"
        )
    # Existing OTP requests were created without verifying a password.
    op.execute("DELETE FROM password_resets")


def downgrade() -> None:
    if op.get_context().as_sql:
        raise RuntimeError("Run this credential migration downgrade against the database")
    pending = op.get_bind().scalar(
        sa.text("SELECT 1 FROM editors WHERE temporary_password_expires_at IS NOT NULL LIMIT 1")
    )
    if pending or op.get_bind().scalar(sa.text("SELECT 1 FROM editor_recreations LIMIT 1")):
        raise RuntimeError("Complete pending temporary editor setup before downgrade")
    op.execute("DELETE FROM password_resets")
    op.drop_column("editors", "temporary_password_expires_at")
    op.drop_table("editor_recreations")
