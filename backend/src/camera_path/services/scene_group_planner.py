"""Pure hierarchy planning over a project's ordered, already-resolved scene records."""

from collections.abc import Sequence
from dataclasses import dataclass

import numpy as np

from camera_path.services.scene_transforms import affine_array, pack_affine, trs_matrix


@dataclass(frozen=True, slots=True)
class SceneGroupNode:
    id: str
    parent_id: str | None
    position: tuple[float, float, float]
    quaternion: tuple[float, float, float, float]
    scale: tuple[float, float, float]
    local_matrix: Sequence[float] | None
    visible: bool
    group: bool
    spatial: bool
    can_parent: bool

    def matrix(self) -> np.ndarray:
        if self.local_matrix is not None:
            return affine_array(self.local_matrix)
        return trs_matrix(self.position, self.quaternion, self.scale)


@dataclass(frozen=True, slots=True)
class PlacementMove:
    object_id: str
    position: tuple[float, float, float]
    local_matrix: tuple[float, ...] | None
    visible: bool


@dataclass(frozen=True, slots=True)
class GroupPlan:
    parent_id: str | None
    position: tuple[float, float, float]
    members: tuple[PlacementMove, ...]


@dataclass(frozen=True, slots=True)
class UngroupPlan:
    parent_id: str | None
    members: tuple[PlacementMove, ...]


def _ancestor_ids(by_id: dict[str, SceneGroupNode], node: SceneGroupNode) -> tuple[str, ...]:
    seen, chain = {node.id}, []
    parent = node.parent_id
    while parent is not None:
        if parent in seen:
            raise ValueError("Scene hierarchy cannot contain a cycle")
        if parent not in by_id:
            raise KeyError("Parent scene object not found in this project")
        if not by_id[parent].can_parent:
            raise ValueError("Scene hierarchy contains a non-parentable object")
        seen.add(parent)
        chain.append(parent)
        parent = by_id[parent].parent_id
    return tuple(chain)


def _move(node: SceneGroupNode, matrix: np.ndarray, *, keep_trs: bool, visible: bool):
    if not np.isfinite(matrix).all():
        raise ValueError("Resulting local transform must be finite")
    return PlacementMove(
        node.id,
        tuple(matrix[:3, 3].tolist()),
        None if keep_trs and node.local_matrix is None else pack_affine(matrix),
        visible,
    )


def plan_group(nodes: Sequence[SceneGroupNode], object_ids: Sequence[str]) -> GroupPlan:
    """Use the closest common containing ancestor and the first moved origin as the pivot."""
    selected = set(object_ids)
    if len(selected) != len(object_ids) or len(selected) < 2:
        raise ValueError("Select at least two distinct scene objects")
    by_id = {node.id: node for node in nodes}
    if not selected <= by_id.keys():
        raise KeyError("Selected scene object not found in this project")
    selected_nodes = [node for node in nodes if node.id in selected]
    if not all(node.spatial for node in selected_nodes):
        raise ValueError("Only spatial scene objects can be grouped")
    paths = {node.id: _ancestor_ids(by_id, node) for node in selected_nodes}
    top = [node for node in selected_nodes if selected.isdisjoint(paths[node.id])]
    common = set(paths[top[0].id]).intersection(*(paths[node.id] for node in top[1:]))
    parent = next((ancestor for ancestor in paths[top[0].id] if ancestor in common), None)
    frames = []
    try:
        with np.errstate(over="raise", invalid="raise"):
            for node in top:
                path = paths[node.id]
                cut = path[: path.index(parent)] if parent is not None else path
                # This chain evaluates inverse(parent world) @ old world without
                # composing/inverting their shared prefix or rounding through TRS.
                frame = node.matrix()
                for ancestor in cut:
                    frame = by_id[ancestor].matrix() @ frame
                frames.append((node, frame, cut))
            pivot = frames[0][1][:3, 3].copy()
            # Very distant origins can lose detail when subtracting a large pivot.
            # In that case the containing frame's own origin is a lossless pivot.
            for _, frame, _ in frames:
                origin = frame[:3, 3]
                with np.errstate(over="ignore", invalid="ignore"):
                    if not np.allclose(pivot + (origin - pivot), origin, rtol=1e-14, atol=0):
                        pivot = np.zeros(3)
                        break
            members = []
            for node, frame, cut in frames:
                frame[:3, 3] -= pivot
                members.append(
                    _move(
                        node,
                        frame,
                        keep_trs=not cut,
                        visible=node.visible and all(by_id[ancestor].visible for ancestor in cut),
                    )
                )
    except FloatingPointError as error:
        raise ValueError("Resulting local transform must be finite") from error
    return GroupPlan(parent, tuple(pivot.tolist()), tuple(members))


def plan_ungroup(nodes: Sequence[SceneGroupNode], group_id: str) -> UngroupPlan:
    """Promote direct children only, keeping each child subtree and effective visibility."""
    by_id = {node.id: node for node in nodes}
    group = by_id.get(group_id)
    if group is None:
        raise KeyError("Scene group not found in this project")
    if not group.group:
        raise ValueError("Only a scene group can be ungrouped")
    _ancestor_ids(by_id, group)
    group_local = group.matrix()
    only_translation = np.array_equal(group_local[:3, :3], np.eye(3))
    members = []
    try:
        with np.errstate(over="raise", invalid="raise"):
            for node in nodes:
                if node.parent_id != group_id:
                    continue
                if not node.spatial:
                    raise ValueError("Scene groups cannot contain non-spatial objects")
                members.append(
                    _move(
                        node,
                        group_local @ node.matrix(),
                        keep_trs=only_translation,
                        visible=group.visible and node.visible,
                    )
                )
    except FloatingPointError as error:
        raise ValueError("Resulting local transform must be finite") from error
    return UngroupPlan(group.parent_id, tuple(members))
