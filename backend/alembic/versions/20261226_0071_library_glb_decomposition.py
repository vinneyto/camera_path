"""Retain immutable GLB decomposition provenance with the derived Library item."""

import sqlalchemy as sa

from alembic import op

revision = "20261226_0071"
down_revision = "20261226_0070"
branch_labels = None
depends_on = None


def _begin() -> sa.Connection:
    bind = op.get_bind()
    if bind.dialect.name == "sqlite":
        # Acquire the physical writer transaction so the downgrade cannot race publication.
        bind.exec_driver_sql("UPDATE library_assets SET size_bytes = size_bytes WHERE 0")
    return bind


def upgrade():
    _begin()
    op.add_column("library_assets", sa.Column("glb_decomposition", sa.JSON(), nullable=True))


def downgrade():
    has_provenance = (
        _begin()
        .exec_driver_sql("SELECT 1 FROM library_assets WHERE glb_decomposition IS NOT NULL LIMIT 1")
        .first()
    )
    if has_provenance:
        raise RuntimeError(
            "Cannot downgrade while Library items retain GLB decomposition provenance"
        )
    op.drop_column("library_assets", "glb_decomposition")
