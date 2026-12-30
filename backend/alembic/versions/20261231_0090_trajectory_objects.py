"""Store independent project trajectory geometry."""

import sqlalchemy as sa

from alembic import op

revision = "20261231_0090_trajectory_objects"
down_revision = "20261230_0089_merge_touch_history"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("projects", sa.Column("trajectory_objects", sa.JSON(), nullable=True))


def downgrade() -> None:
    connection = op.get_bind()
    # Start a physical SQLite transaction before checking and changing schema.
    connection.exec_driver_sql("UPDATE projects SET revision = revision WHERE 0")
    if connection.execute(
        sa.text(
            "SELECT 1 FROM projects WHERE trajectory_objects IS NOT NULL "
            "AND trajectory_objects != '[]' LIMIT 1"
        )
    ).first():
        raise RuntimeError("Cannot downgrade with saved trajectory objects")
    # Position, orientation and FOV can all be authored without a curve.
    if connection.scalar(
        sa.text("""
            SELECT EXISTS (
                SELECT 1 FROM project_timelines
                WHERE json_extract(data, '$.camera_position') IS NOT NULL
                   OR json_extract(data, '$.camera_orientation') IS NOT NULL
                   OR json_extract(data, '$.camera_fov') IS NOT NULL
            )
        """)
    ):
        raise RuntimeError("Cannot downgrade with saved native camera tracks")

    # An undo/redo entry can retain native geometry or camera tracks after
    # they have been removed from the current project. The old replay engine
    # must not restore data it cannot evaluate or reference a dropped column.
    if connection.scalar(
        sa.text("""
            SELECT EXISTS (
                SELECT 1 FROM scene_edit_history AS history, json_each(history.operations) AS step
                WHERE (
                    json_extract(step.value, '$.table') = 'projects' AND (
                        json_type(step.value, '$.before.trajectory_objects') IS NOT NULL
                        OR json_type(step.value, '$.after.trajectory_objects') IS NOT NULL
                    )
                ) OR (
                    json_extract(step.value, '$.table') = 'project_timelines' AND (
                        json_type(step.value, '$.before.data.camera_position') IS NOT NULL
                        OR json_type(step.value, '$.after.data.camera_position') IS NOT NULL
                        OR json_type(step.value, '$.before.data.camera_orientation') IS NOT NULL
                        OR json_type(step.value, '$.after.data.camera_orientation') IS NOT NULL
                        OR json_type(step.value, '$.before.data.camera_fov') IS NOT NULL
                        OR json_type(step.value, '$.after.data.camera_fov') IS NOT NULL
                    )
                )
            )
        """)
    ):
        raise RuntimeError("Cannot downgrade with native trajectory or camera scene history")

    # Normal writes omit null native fields. Explicit nulls are also lossless
    # to remove, and otherwise the older PATCH contract treats them as unknown.
    connection.exec_driver_sql("""
        UPDATE project_timelines
        SET data = json_remove(data, '$.camera_position', '$.camera_orientation', '$.camera_fov')
        WHERE json_type(data, '$.camera_position') = 'null'
           OR json_type(data, '$.camera_orientation') = 'null'
           OR json_type(data, '$.camera_fov') = 'null'
    """)
    op.drop_column("projects", "trajectory_objects")
