"""Store per-file bounds and replace stale asset-level project bounds without reading files."""

from itertools import groupby
from operator import itemgetter

import sqlalchemy as sa

from alembic import op
from camera_path.models import BoundingBox
from camera_path.persistence.project_bounds import (
    calculate_project_bbox,
    legacy_scene_bounds_inputs,
    projects,
    scene_bounds_inputs,
)

revision = "20261216_0051"
down_revision = "20261216_0050"
branch_labels = None
depends_on = None


def _refresh_projects(connection, inputs):
    scene = sa.table(
        "scene_objects",
        sa.column("id"),
        sa.column("project_id"),
        sa.column("library_asset_id"),
        sa.column("library_asset_file_id"),
        sa.column("light"),
    )
    files = sa.table(
        "library_asset_files",
        sa.column("id"),
        sa.column("asset_id"),
        sa.column("format"),
    )
    project_id = inputs.selected_columns.project_id
    affected = sa.select(scene.c.project_id).where(scene.c.library_asset_id.is_not(None))
    # Image placements, if present, are backgrounds, not model geometry. Distinguish
    # them from unknown or missing model files using the exact stored reference.
    backgrounds = (
        sa.select(scene.c.id)
        .select_from(
            scene.join(
                files,
                sa.and_(
                    scene.c.library_asset_id == files.c.asset_id,
                    scene.c.library_asset_file_id == files.c.id,
                ),
            )
        )
        .where(files.c.format.in_(("png", "jpg", "jpeg", "webp")))
    )
    non_geometry = sa.select(scene.c.id).where(scene.c.light.is_not(None))
    query = inputs.where(
        project_id.in_(affected),
        inputs.selected_columns.id.not_in(backgrounds),
        inputs.selected_columns.id.not_in(non_geometry),
    )
    with connection.execute(query.order_by(project_id)) as result:
        for pid, objects in groupby(result.mappings(), key=itemgetter("project_id")):
            connection.execute(
                projects.update()
                .where(projects.c.id == pid)
                .values(bbox=calculate_project_bbox(objects))
            )


def _begin(connection):
    if connection.dialect.name == "sqlite":
        # Start a physical transaction before DDL on legacy SQLite drivers.
        connection.exec_driver_sql("UPDATE projects SET revision = revision WHERE 0")


def upgrade() -> None:
    if op.get_context().as_sql:
        raise RuntimeError("Library file bounds backfill needs a live database connection")
    connection = op.get_bind()
    _begin(connection)
    op.add_column(
        "library_asset_files", sa.Column("bbox", sa.JSON(none_as_null=True), nullable=True)
    )
    # The legacy upload path never supplied a box. Legacy publication metadata is
    # attributable only when the ready asset has one file and its original key,
    # format and size still match that primary file. No metadata is shared across LODs.
    files = sa.table(
        "library_asset_files",
        sa.column("asset_id"),
        sa.column("id"),
        sa.column("bbox", sa.JSON(none_as_null=True)),
    )
    with connection.exec_driver_sql("""
        SELECT f.asset_id, f.id, a.bbox
        FROM library_assets a JOIN library_asset_files f ON a.id = f.asset_id
        WHERE a.status = 'ready' AND a.bbox IS NOT NULL AND f.is_primary = 1
          AND f.format IN ('ply', 'sog', 'glb') AND f.format = a.format
          AND f.object_key = a.object_key AND f.size_bytes = a.size_bytes
          AND NOT EXISTS (SELECT 1 FROM library_asset_files sibling
                          WHERE sibling.asset_id = f.asset_id AND sibling.id <> f.id)
    """) as rows:
        for asset_id, file_id, raw_bbox in rows:
            try:
                bbox = BoundingBox.model_validate_json(raw_bbox)
            except ValueError:
                continue
            connection.execute(
                files.update()
                .where(files.c.asset_id == asset_id, files.c.id == file_id)
                .values(bbox=bbox.model_dump(mode="json"))
            )
    _refresh_projects(connection, scene_bounds_inputs)


def downgrade() -> None:
    connection = op.get_bind()
    _begin(connection)
    _refresh_projects(connection, legacy_scene_bounds_inputs)
    op.drop_column("library_asset_files", "bbox")
