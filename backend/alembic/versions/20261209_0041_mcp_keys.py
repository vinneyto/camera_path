"""Store independently revocable, project-scoped MCP credentials."""

import sqlalchemy as sa

from alembic import op
from camera_path.persistence.migration_schema import ensure_index, ensure_table

revision = "20261209_0041"
down_revision = "20261209_0040"
branch_labels = None
depends_on = None


def upgrade() -> None:
    ensure_table(
        "mcp_keys",
        sa.Column("id", sa.Text(), primary_key=True),
        sa.Column(
            "project_id",
            sa.Text(),
            sa.ForeignKey("projects.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("name", sa.Text(), nullable=False),
        sa.Column("digest", sa.Text(), nullable=False, unique=True),
        sa.Column("can_write", sa.Boolean(), nullable=False),
    )
    ensure_index("ix_mcp_keys_project_id", "mcp_keys", ["project_id"])


def downgrade() -> None:
    op.drop_table("mcp_keys")
