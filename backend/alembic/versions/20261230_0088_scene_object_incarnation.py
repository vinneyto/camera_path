"""Give existing scene placements an identity for safe history replay."""

import sqlalchemy as sa

from alembic import op

revision = "20261230_0088_scene_incarnation"
down_revision = "20261230_0087_scene_history"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # Start a physical SQLite write transaction before ALTER TABLE. If the
    # backfill fails, roll back both the schema and the Alembic revision.
    op.execute("UPDATE projects SET revision = revision WHERE 0")
    op.add_column("scene_objects", sa.Column("incarnation", sa.Text()))
    # A downgrade and re-upgrade must not reissue a previous lifetime for an ID.
    op.execute("UPDATE scene_objects SET incarnation = 'legacy:' || lower(hex(randomblob(16)))")


def downgrade() -> None:
    op.execute("UPDATE projects SET revision = revision WHERE 0")
    # An older Draft cannot safely replay the new placement and ordering data.
    # Preserve the history and fail before changing the schema rather than
    # stripping fields or silently discarding undo/redo entries.
    if op.get_bind().scalar(
        sa.text("""
            SELECT EXISTS (
                SELECT 1 FROM scene_edit_history AS history, json_each(history.operations) AS step
                WHERE json_type(step.value, '$.order_sizes') IS NOT NULL
                   OR json_type(step.value, '$.placement_basis') IS NOT NULL
                   OR json_type(step.value, '$.before.incarnation') IS NOT NULL
                   OR json_type(step.value, '$.after.incarnation') IS NOT NULL
            )
        """)
    ):
        raise RuntimeError("Restore a pre-migration backup to downgrade with newer scene history")
    op.drop_column("scene_objects", "incarnation")
