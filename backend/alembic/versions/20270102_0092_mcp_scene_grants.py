"""Explicit opt-in grants for MCP object lookup and editing."""

import sqlalchemy as sa

from alembic import op

revision = "20270102_0092_mcp_scene_grants"
down_revision = "20270101_0091_project_duplicate"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.get_bind().exec_driver_sql("UPDATE mcp_keys SET can_write = can_write WHERE 0")
    for name in ("scene_read", "scene_write"):
        op.add_column(
            "mcp_keys", sa.Column(name, sa.Boolean(), nullable=False, server_default=sa.false())
        )


def downgrade() -> None:
    connection = op.get_bind()
    connection.exec_driver_sql("UPDATE mcp_keys SET can_write = can_write WHERE 0")
    # Revocation or explicit removal of expanded keys is required before rollback.
    if connection.exec_driver_sql(
        "SELECT 1 FROM mcp_keys WHERE scene_read OR scene_write LIMIT 1"
    ).first():
        raise RuntimeError("Revoke expanded MCP keys before downgrading")
    for name in ("scene_write", "scene_read"):
        op.drop_column("mcp_keys", name)
