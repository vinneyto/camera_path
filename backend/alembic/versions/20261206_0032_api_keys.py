"""Store revocable API keys for agents and workers."""

import sqlalchemy as sa

from alembic import op
from camera_path.persistence.migration_schema import ensure_table

revision = "20261206_0032"
down_revision = "20261206_0031"
branch_labels = None
depends_on = None


def upgrade():
    ensure_table(
        "api_keys",
        sa.Column("id", sa.Text(), primary_key=True),
        sa.Column("name", sa.Text(), nullable=False),
        sa.Column("role", sa.Text(), nullable=False),
        sa.Column("digest", sa.Text(), nullable=False, unique=True),
        sa.Column("credential_version", sa.Text(), nullable=False),
        sa.Column("created_at", sa.Integer(), nullable=False),
        sa.CheckConstraint("role IN ('agent', 'worker')", name="ck_api_keys_role"),
    )


def downgrade():
    op.drop_table("api_keys")
