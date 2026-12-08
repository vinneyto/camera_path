"""Store verified social identities and Telegram enrollment state."""

import sqlalchemy as sa

from alembic import op
from camera_path.persistence.migration_schema import ensure_table

revision = "20261208_0034"
down_revision = "20261206_0033"
branch_labels = None
depends_on = None


def upgrade() -> None:
    ensure_table(
        "linked_identities",
        sa.Column(
            "editor_id",
            sa.Text(),
            sa.ForeignKey("editors.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("provider", sa.Text(), primary_key=True),
        sa.Column("external_user_id", sa.Text(), nullable=False),
        sa.Column("username", sa.Text()),
        sa.Column("private_chat_id", sa.Text()),
        sa.Column("verified_at", sa.Integer(), nullable=False),
        sa.UniqueConstraint("provider", "external_user_id"),
    )
    ensure_table(
        "telegram_enrollments",
        sa.Column("token_digest", sa.Text(), primary_key=True),
        sa.Column("session_id", sa.Text()),
        sa.Column("credential_version", sa.Text(), nullable=False),
        sa.Column("bot_id", sa.Text(), nullable=False),
        sa.Column("expires_at", sa.Integer(), nullable=False),
        sa.Column("attempts", sa.Integer(), nullable=False),
        sa.Column("external_user_id", sa.Text()),
        sa.Column("username", sa.Text()),
        sa.Column("private_chat_id", sa.Text()),
        sa.Column("code_digest", sa.Text()),
        sa.Column("delivered", sa.Boolean(), nullable=False),
    )
    columns = (
        set()
        if op.get_context().as_sql
        else {column["name"] for column in sa.inspect(op.get_bind()).get_columns("auth_challenges")}
    )
    if "provider" not in columns:
        op.add_column(
            "auth_challenges",
            sa.Column("provider", sa.Text(), server_default="email", nullable=False),
        )
    if "session_id" not in columns:
        op.add_column("auth_challenges", sa.Column("session_id", sa.Text()))


def downgrade() -> None:
    op.execute("DELETE FROM auth_challenges WHERE provider != 'email' OR session_id IS NOT NULL")
    with op.batch_alter_table("auth_challenges") as table:
        table.drop_column("session_id")
        table.drop_column("provider")
    op.drop_table("telegram_enrollments")
    op.drop_table("linked_identities")
