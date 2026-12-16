"""Store and backfill the world-space bounds of each project's models."""

from itertools import groupby
from operator import itemgetter

import sqlalchemy as sa

from alembic import op
from camera_path.persistence.project_bounds import (
    calculate_project_bbox,
    legacy_scene_bounds_inputs,
    projects,
)

revision = "20261213_0045"
down_revision = "20261210_0044"
branch_labels = None
depends_on = None


def upgrade() -> None:
    if op.get_context().as_sql:
        raise RuntimeError("Project bounds backfill needs a live database connection")
    connection = op.get_bind()
    if connection.dialect.name == "sqlite":
        # Ensure legacy sqlite transaction mode starts a real transaction before DDL;
        # a failed backfill must not leave the column installed at the old revision.
        connection.exec_driver_sql("UPDATE projects SET revision = revision WHERE 0")
    op.add_column("projects", sa.Column("bbox", sa.JSON(none_as_null=True), nullable=True))
    project_id = legacy_scene_bounds_inputs.selected_columns.project_id
    with connection.execute(legacy_scene_bounds_inputs.order_by(project_id)) as result:
        for pid, objects in groupby(result.mappings(), key=itemgetter("project_id")):
            bbox = calculate_project_bbox(objects)
            if bbox is not None:
                connection.execute(projects.update().where(projects.c.id == pid).values(bbox=bbox))


def downgrade() -> None:
    # Derived data only; all scene objects, assets and project revisions are preserved.
    op.drop_column("projects", "bbox")
