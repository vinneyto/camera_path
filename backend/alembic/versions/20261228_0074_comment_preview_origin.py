"""Distinguish pins placed on preview geometry from ordinary proposal peers."""

import sqlalchemy as sa

from alembic import op

revision = "20261228_0074"
down_revision = "20261227_0073"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # All pre-existing pins, including proposal peers, were placed on the saved scene.
    op.add_column(
        "comment_pins",
        sa.Column("preview_origin", sa.Boolean(), server_default=sa.false(), nullable=False),
    )


def downgrade() -> None:
    # A downgrade would render former preview hits as ordinary saved-scene pins.
    bind = op.get_bind()
    # Hold the SQLite writer through both the safety check and the schema change.
    bind.exec_driver_sql("UPDATE comment_pins SET id=id WHERE 0")
    if bind.scalar(sa.text("SELECT 1 FROM comment_pins WHERE preview_origin LIMIT 1")):
        raise RuntimeError("Cannot downgrade while comments placed on preview geometry exist")
    op.drop_column("comment_pins", "preview_origin")
