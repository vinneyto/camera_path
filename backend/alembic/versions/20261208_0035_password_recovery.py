"""Persist single-use editor password recovery challenges."""

import sqlalchemy as sa

from alembic import op
from camera_path.persistence.migration_schema import ensure_table

revision = "20261208_0035"
down_revision = "20261208_0034"
branch_labels = None
depends_on = None


def upgrade() -> None:
    ensure_table(
        "password_resets",
        sa.Column(
            "editor_id",
            sa.Text(),
            sa.ForeignKey("editors.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("credential_version", sa.Text(), nullable=False),
        sa.Column("provider", sa.Text(), nullable=False),
        sa.Column("challenge_digest", sa.Text(), nullable=False),
        sa.Column("code_digest", sa.Text(), nullable=False),
        sa.Column("expires_at", sa.Integer(), nullable=False),
        sa.Column("resend_at", sa.Integer(), nullable=False),
        sa.Column("attempts", sa.Integer(), nullable=False),
        sa.Column("delivered", sa.Boolean(), nullable=False),
    )


def downgrade() -> None:
    op.drop_table("password_resets")
