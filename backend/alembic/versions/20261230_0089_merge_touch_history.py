"""Join the mobile touch-scroll and scene-history migration branches."""

revision = "20261230_0089_merge_touch_history"
down_revision = ("20261230_0086_touch_scroll", "20261230_0088_scene_incarnation")
branch_labels = None
depends_on = None


def upgrade() -> None:
    pass


def downgrade() -> None:
    pass
