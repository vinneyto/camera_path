"""Store installation-wide Hermes comment provider metadata and encrypted credentials."""

import sqlalchemy as sa

from alembic import op

revision = "20261226_0072"
down_revision = "20261226_0071"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    if bind.dialect.name == "sqlite":
        bind.exec_driver_sql("UPDATE projects SET revision = revision WHERE 0")
    op.create_table(
        "hermes_comment_provider_settings",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("model", sa.Text(), nullable=False),
        sa.CheckConstraint("id = 1", name="ck_hermes_comment_provider_singleton"),
    )
    op.create_table(
        "hermes_comment_provider_secret",
        sa.Column(
            "id",
            sa.Integer(),
            sa.ForeignKey("hermes_comment_provider_settings.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("ciphertext", sa.LargeBinary(), nullable=False),
    )


def downgrade() -> None:
    bind = op.get_bind()
    if bind.dialect.name == "sqlite":
        bind.exec_driver_sql("UPDATE hermes_comment_provider_settings SET model = model WHERE 0")
    if bind.execute(sa.text("SELECT 1 FROM hermes_comment_provider_settings LIMIT 1")).scalar():
        raise RuntimeError("Refusing to erase managed Hermes comment provider settings")
    op.drop_table("hermes_comment_provider_secret")
    op.drop_table("hermes_comment_provider_settings")
