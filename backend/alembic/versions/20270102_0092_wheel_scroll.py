"""Save the desktop wheel Camera View scroll direction per editor profile."""

import sqlalchemy as sa

from alembic import op

revision = "20270102_0092_wheel_scroll"
down_revision = "20270101_0091_project_duplicate"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("editor_settings", sa.Column("invert_wheel_camera_scroll", sa.Boolean))


def downgrade() -> None:
    op.drop_column("editor_settings", "invert_wheel_camera_scroll")
