"""Load authorized placement dependencies and compare immutable proposal compatibility."""

import hashlib
import json
from collections import defaultdict
from dataclasses import dataclass
from functools import cached_property

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.persistence.records import LibraryAssetFileRecord as AssetFile
from camera_path.persistence.records import SceneObjectRecord as Placement
from camera_path.services.scene_diff_operations import (
    SceneDiffAsset,
    SceneDiffDeleteLight,
    SceneDiffDeleteModel,
    SceneDiffUpdateLight,
    SceneDiffUpdateModel,
)


def fingerprint(value) -> str:
    data = json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()
    return hashlib.sha256(data).hexdigest()


@dataclass(frozen=True)
class PlacementGraph:
    placements: dict[str, dict]
    incarnations: dict[str, str | None]
    # Storage identity is for the compatibility fence only, never provider data.
    file_identities: dict[str, tuple[str, str | None]]

    @cached_property
    def children(self) -> dict[str, list[str]]:
        children: dict[str, list[str]] = defaultdict(list)
        for object_id, row in self.placements.items():
            if row["parent_id"] is not None:
                children[row["parent_id"]].append(object_id)
        return children

    def dependencies(self, operations) -> tuple[str, list[SceneDiffAsset]] | None:
        return self.placement_dependencies({op.object_id for op in operations})

    def placement_dependencies(
        self, targets: set[str], *, omit_target_fields: frozenset[str] = frozenset()
    ) -> tuple[str, list[SceneDiffAsset]] | None:
        # A local edit can change the world presentation of an entire subtree.
        # Its inherited frame depends on its ancestors, not their other children.
        # Sort indexes can shift on unrelated sibling deletion, so aren't identity.
        subtree = set()
        stack = list(targets)
        while stack:
            object_id = stack.pop()
            if object_id not in subtree:
                subtree.add(object_id)
                stack.extend(self.children.get(object_id, ()))
        related = set(subtree)
        for target in targets:
            row = self.placements.get(target)
            if row is None:
                return None
            parent = row["parent_id"]
            while parent is not None and parent not in related:
                related.add(parent)
                row = self.placements.get(parent)
                if row is None:
                    return None
                parent = row["parent_id"]
        dependency_rows = []
        assets = set()
        for object_id in sorted(related):
            if not self.incarnations.get(object_id):
                return None
            row = dict(self.placements[object_id])
            row.pop("sort_order")
            if object_id in targets:
                for field in omit_target_fields:
                    row.pop(field)
            asset = row["asset"]
            if asset is not None:
                if asset["format"] is None or asset["file_id"] is None:
                    return None
                assets.add((asset["id"], asset["file_id"]))
            dependency_rows.append(
                [
                    self.incarnations[object_id],
                    row,
                    self.file_identities.get(object_id),
                ]
            )
        return fingerprint(dependency_rows), [
            SceneDiffAsset(asset_id=asset_id, file_id=file_id)
            for asset_id, file_id in sorted(assets)
        ]


def _placement_closure(project_id: str, targets: set[str]):
    # Each CTE follows one direction from the targets: going up and then down
    # could unnecessarily read every sibling of a selected leaf. UNION keeps
    # even a malformed legacy cycle bounded to distinct project placements.
    seed = select(Placement.id, Placement.parent_id).where(
        Placement.project_id == project_id, Placement.id.in_(targets)
    )
    up = seed.cte("proposal_ancestors", recursive=True)
    down = seed.cte("proposal_descendants", recursive=True)
    ancestors = up.union(
        select(Placement.id, Placement.parent_id)
        .join(up, Placement.id == up.c.parent_id)
        .where(Placement.project_id == project_id)
    )
    descendants = down.union(
        select(Placement.id, Placement.parent_id)
        .join(down, Placement.parent_id == down.c.id)
        .where(Placement.project_id == project_id)
    )
    return select(ancestors.c.id).union(select(descendants.c.id))


async def load_placement_graph(
    session: AsyncSession, project_id: str, *, targets: set[str] | None = None
) -> PlacementGraph:
    scope = [Placement.project_id == project_id]
    if targets is not None:
        scope.append(Placement.id.in_(_placement_closure(project_id, targets)))
    rows = await session.execute(
        select(
            Placement,
            AssetFile.format,
            AssetFile.size_bytes,
            AssetFile.bbox,
            AssetFile.object_key,
            AssetFile.sha256,
        )
        .outerjoin(
            AssetFile,
            (AssetFile.asset_id == Placement.library_asset_id)
            & (AssetFile.id == Placement.library_asset_file_id),
        )
        .where(*scope)
        .order_by(Placement.sort_order)
    )
    graph = {}
    incarnations = {}
    file_identities = {}
    for row, file_format, size, bbox, key, digest in rows:
        incarnations[row.id] = row.incarnation
        if key is not None:
            file_identities[row.id] = (key, digest)
        graph[row.id] = {
            "id": row.id,
            "name": row.name,
            "parent_id": row.parent_id,
            "kind": "skybox" if row.is_skybox else "light" if row.light is not None else "model",
            "visible": row.visible,
            "sort_order": row.sort_order,
            "position": [row.position_x, row.position_y, row.position_z],
            "quaternion": [row.quaternion_x, row.quaternion_y, row.quaternion_z, row.quaternion_w],
            "scale": [row.scale_x, row.scale_y, row.scale_z],
            "primitive": json.loads(row.primitive) if row.primitive is not None else None,
            "light": row.light,
            "asset": None
            if row.library_asset_id is None
            else {
                "id": row.library_asset_id,
                "file_id": row.library_asset_file_id,
                "format": file_format,
                "size_bytes": size,
                "bbox": bbox,
            },
        }
    return PlacementGraph(graph, incarnations, file_identities)


def deletion_targets(operations) -> set[str]:
    return {
        op.object_id
        for op in operations
        if isinstance(op, (SceneDiffDeleteModel, SceneDiffDeleteLight))
    }


def proposal_summary(operations) -> str:
    deletes = sum(isinstance(op, (SceneDiffDeleteModel, SceneDiffDeleteLight)) for op in operations)
    updates = sum(isinstance(op, (SceneDiffUpdateModel, SceneDiffUpdateLight)) for op in operations)
    labels = []
    if updates:
        labels.append(f"{updates} placement update" + ("s" if updates != 1 else ""))
    if deletes:
        labels.append(f"{deletes} placement deletion" + ("s" if deletes != 1 else ""))
    return ", ".join(labels)
