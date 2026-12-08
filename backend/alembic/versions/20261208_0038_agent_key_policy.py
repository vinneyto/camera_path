"""Give API keys an expiry and explicit destructive permissions."""

import sqlalchemy as sa

from alembic import op

revision = "20261208_0038"
down_revision = "20261208_0037"
branch_labels = None
depends_on = None


def upgrade() -> None:
    existing = (
        set()
        if op.get_context().as_sql
        else {column["name"] for column in sa.inspect(op.get_bind()).get_columns("api_keys")}
    )
    if "expires_at" not in existing:
        op.add_column(
            "api_keys", sa.Column("expires_at", sa.Integer(), nullable=False, server_default="0")
        )
        # Give existing clients a rotation window after the upgrade.
        op.execute(
            "UPDATE api_keys SET expires_at = CAST(strftime('%s', 'now') AS INTEGER) + 30 * 86400 "
            "WHERE expires_at = 0"
        )
    if "allow_destructive" not in existing:
        op.add_column(
            "api_keys",
            sa.Column("allow_destructive", sa.Boolean(), nullable=False, server_default=sa.false()),
        )


def downgrade() -> None:
    # Older releases cannot enforce expiry or limited agent permissions.
    op.execute("DELETE FROM local_agent_keys")
    op.execute("DELETE FROM api_keys")
    op.drop_column("api_keys", "allow_destructive")
    op.drop_column("api_keys", "expires_at")
