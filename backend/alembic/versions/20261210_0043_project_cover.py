"""Store optional project cover images."""

import sqlalchemy as sa

from alembic import op

revision = "20261210_0043"
down_revision = "20261209_0042"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("projects", sa.Column("cover_version", sa.Text()))
    op.add_column("projects", sa.Column("cover_image", sa.LargeBinary()))


def downgrade() -> None:
    op.drop_column("projects", "cover_image")
    op.drop_column("projects", "cover_version")
