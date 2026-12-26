"""Derive project bounds from persisted scene placement and model-local metadata only."""

from itertools import product

import numpy as np
import sqlalchemy as sa
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.models import BoundingBox
from camera_path.persistence.skybox import has_skybox_file

_TRANSFORM_COLUMNS = {
    name: tuple(f"{name}_{axis}" for axis in axes)
    for name, axes in (("position", "xyz"), ("quaternion", "xyzw"), ("scale", "xyz"))
}
# Explicit projections so historical backfills do not depend on ORM definitions.
projects = sa.table("projects", sa.column("id"), sa.column("bbox", sa.JSON(none_as_null=True)))
_objects = sa.table(
    "scene_objects",
    *(
        sa.column(name)
        for name in (
            "id",
            "project_id",
            "parent_id",
            "primitive",
            "library_asset_id",
            "library_asset_file_id",
            "light",  # Only referenced by the runtime query, never by the 0045 backfill.
            *(column for columns in _TRANSFORM_COLUMNS.values() for column in columns),
        )
    ),
    sa.column("is_group", sa.Boolean),
    sa.column("local_matrix", sa.JSON(none_as_null=True)),
)
_assets = sa.table("library_assets", *(sa.column(name) for name in ("id", "bbox", "status")))
_files = sa.table(
    "library_asset_files", *(sa.column(name) for name in ("asset_id", "id", "format", "bbox"))
)
_scene_inputs = sa.select(
    _objects.c.id,
    _objects.c.project_id,
    _objects.c.parent_id,
    _objects.c.primitive,
    *(_objects.c[name] for columns in _TRANSFORM_COLUMNS.values() for name in columns),
).select_from(
    _objects.outerjoin(
        _files,
        (_files.c.asset_id == _objects.c.library_asset_id)
        & (_files.c.id == _objects.c.library_asset_file_id)
        & _files.c.format.in_(("ply", "sog", "glb")),
    ).outerjoin(_assets, (_assets.c.id == _files.c.asset_id) & (_assets.c.status == "ready"))
)
legacy_scene_bounds_inputs = _scene_inputs.add_columns(
    sa.cast(_assets.c.bbox, sa.Text).label("asset_bbox")
)
scene_bounds_inputs = _scene_inputs.add_columns(
    sa.cast(sa.case((_assets.c.id.is_not(None), _files.c.bbox)), sa.Text).label("asset_bbox")
)

# All three procedural geometries are centered unit shapes (frontend primitive-constants.ts).
_UNIT_BOUNDS = BoundingBox(min=(-0.5, -0.5, -0.5), max=(0.5, 0.5, 0.5))


def _local_matrix(entry):
    from camera_path.services.scene_transforms import affine_array, trs_matrix

    if (matrix := entry.get("local_matrix")) is not None:
        return affine_array(matrix)
    position, quaternion, scale = (
        tuple(float(entry[column]) for column in names) for names in _TRANSFORM_COLUMNS.values()
    )
    return trs_matrix(position, quaternion, scale)


def calculate_project_bbox(entries) -> dict | None:
    """Union the eight corners of each geometry box after full affine composition."""
    # Avoid loading the service package (which imports repositories) during module import.
    from camera_path.services.scene_primitives import ScenePrimitive

    by_id = {entry["id"]: entry for entry in entries}
    resolved = {}
    lower, upper = np.full(3, np.inf), np.full(3, -np.inf)
    has_geometry = False
    try:
        with np.errstate(over="raise", invalid="raise"):
            for entry in by_id.values():
                object_id = entry["id"]
                pending = []
                visiting = set()
                current = object_id
                # The stored order need not be topological. Cache each matrix once and
                # keep full matrices (parent nonuniform scales can shear rotated children).
                while current is not None and current not in resolved:
                    if current in visiting:
                        return None
                    visiting.add(current)
                    ancestor = by_id[current]
                    pending.append(ancestor)
                    current = ancestor["parent_id"]
                for ancestor in reversed(pending):
                    local = _local_matrix(ancestor)
                    parent = ancestor["parent_id"]
                    resolved[ancestor["id"]] = local if parent is None else resolved[parent] @ local

                if entry.get("is_group"):
                    continue
                if entry["primitive"] is not None:
                    ScenePrimitive.model_validate_json(entry["primitive"])
                    bbox = _UNIT_BOUNDS
                elif entry["asset_bbox"] is not None:
                    bbox = BoundingBox.model_validate_json(entry["asset_bbox"])
                else:
                    return None
                corners = np.array(list(product(*zip(bbox.min, bbox.max, strict=True))))
                world = resolved[object_id]
                points = corners @ world[:3, :3].T + world[:3, 3]
                if not np.isfinite(points).all():
                    return None
                lower = np.minimum(lower, points.min(axis=0))
                upper = np.maximum(upper, points.max(axis=0))
                has_geometry = True
    except (ValueError, KeyError, FloatingPointError):
        # Invalid historical bounds/transforms are unknown, not partial bounds.
        return None
    return {"min": lower.tolist(), "max": upper.tolist()} if has_geometry else None


async def refresh_project_bbox(session: AsyncSession, project_id: str) -> None:
    await session.flush()  # Core projections do not autoflush pending ORM geometry edits.
    # Keep the 0045 backfill projection unchanged; skip non-geometric skyboxes at runtime.
    rows = await session.execute(
        scene_bounds_inputs.add_columns(_objects.c.is_group, _objects.c.local_matrix).where(
            _objects.c.project_id == project_id,
            _objects.c.light.is_(None),
            ~has_skybox_file(_files, _objects.c.library_asset_id, _objects.c.library_asset_file_id),
        )
    )
    bbox = calculate_project_bbox(rows.mappings())
    await session.execute(projects.update().where(projects.c.id == project_id).values(bbox=bbox))
