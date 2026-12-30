"""Save the touch Camera View scroll direction per editor profile."""

import sqlalchemy as sa

from alembic import op

revision = "20261230_0086_touch_scroll"
down_revision = "20261230_0085_comment_timeline_time"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("editor_settings", sa.Column("invert_touch_camera_scroll", sa.Boolean))


def downgrade() -> None:
    op.drop_column("editor_settings", "invert_touch_camera_scroll")
