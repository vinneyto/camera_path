"""Track unfinished first-password setup and its optional Telegram recipient."""

import sqlalchemy as sa

from alembic import op
from camera_path.persistence.migration_schema import ensure_table

revision = "20261208_0037"
down_revision = "20261208_0036"
branch_labels = None
depends_on = None


def upgrade() -> None:
    ensure_table(
        "editor_password_setups",
        sa.Column(
            "editor_id",
            sa.Text(),
            sa.ForeignKey("editors.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("credential_version", sa.Text(), nullable=False),
        sa.Column("telegram_bot_id", sa.Text()),
        sa.Column("telegram_user_id", sa.Text()),
    )


def downgrade() -> None:
    op.execute(
        "DELETE FROM password_resets WHERE editor_id IN "
        "(SELECT editor_id FROM editor_password_setups WHERE telegram_user_id IS NOT NULL)"
    )
    op.drop_table("editor_password_setups")
