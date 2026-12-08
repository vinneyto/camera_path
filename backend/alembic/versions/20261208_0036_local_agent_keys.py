"""Track API keys issued to local Linux agents."""

import sqlalchemy as sa

from alembic import op
from camera_path.persistence.migration_schema import ensure_table

revision = "20261208_0036"
down_revision = "20261208_0035"
branch_labels = None
depends_on = None


def upgrade() -> None:
    ensure_table(
        "local_agent_keys",
        sa.Column("uid", sa.Integer(), primary_key=True),
        sa.Column(
            "api_key_id",
            sa.Text(),
            sa.ForeignKey("api_keys.id", ondelete="CASCADE"),
            nullable=False,
            unique=True,
        ),
    )


def downgrade() -> None:
    op.execute("DELETE FROM api_keys WHERE id IN (SELECT api_key_id FROM local_agent_keys)")
    op.drop_table("local_agent_keys")
