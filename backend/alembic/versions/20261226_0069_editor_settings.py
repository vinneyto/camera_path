"""Keep personal editor preferences separate from the shared viewer profile."""

import sqlalchemy as sa

from alembic import op

revision = "20261226_0069"
down_revision = "20261222_0068"
branch_labels = None
depends_on = None


def _begin() -> sa.Connection:
    bind = op.get_bind()
    if bind.dialect.name == "sqlite":
        # Cover the DDL and Alembic stamp with one physical transaction.
        bind.exec_driver_sql("UPDATE user_settings SET show_grid = show_grid WHERE 0")
    return bind


def upgrade() -> None:
    _begin()
    op.create_table(
        "editor_settings",
        sa.Column("user_id", sa.Text(), primary_key=True),
        sa.Column("webgpu_tile_renderer", sa.Boolean()),
        sa.Column("show_grid", sa.Boolean()),
        sa.Column("gaussian_dpr", sa.Text()),
        sa.Column("accent_color", sa.Text()),
    )


def downgrade() -> None:
    bind = _begin()
    if bind.execute(sa.text("SELECT 1 FROM editor_settings LIMIT 1")).first():
        raise RuntimeError("Remove saved editor preferences before downgrading this revision")
    op.drop_table("editor_settings")
