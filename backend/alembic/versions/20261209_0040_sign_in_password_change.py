"""Bind initial Telegram login challenges and retire password-reset codes."""

import sqlalchemy as sa

from alembic import op
from camera_path.persistence.migration_schema import ensure_table

revision = "20261209_0040"
down_revision = "20261208_0039"
branch_labels = None
depends_on = None


def upgrade() -> None:
    offline = op.get_context().as_sql
    inspector = None if offline else sa.inspect(op.get_bind())
    if offline or "telegram_setup_binding" not in {
        column["name"] for column in inspector.get_columns("auth_challenges")
    }:
        op.add_column("auth_challenges", sa.Column("telegram_setup_binding", sa.Text()))
    if offline or inspector.has_table("password_resets"):
        op.drop_table("password_resets")


def downgrade() -> None:
    op.execute("DELETE FROM auth_challenges WHERE telegram_setup_binding IS NOT NULL")
    op.drop_column("auth_challenges", "telegram_setup_binding")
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
