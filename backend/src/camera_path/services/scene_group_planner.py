"""Pure hierarchy planning over a project's ordered, already-resolved scene records."""

from collections import defaultdict
from collections.abc import Sequence
from dataclasses import dataclass

import numpy as np

from camera_path.services.scene_transforms import affine_array, pack_affine, trs_matrix

_POSE_ERROR = "Cannot preserve world transform in the new hierarchy"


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


def _move(
    node: SceneGroupNode, matrix: np.ndarray, *, keep_trs: bool, visible: bool
) -> PlacementMove:
    if not np.isfinite(matrix).all():
        raise ValueError("Resulting local transform must be finite")
    return PlacementMove(
        node.id,
        tuple(matrix[:3, 3].tolist()),
        None if keep_trs and node.local_matrix is None else pack_affine(matrix),
        visible,
    )


def _same_world(before: np.ndarray, after: np.ndarray) -> bool:
    eps = np.finfo(np.float64).eps
    old_origin, new_origin = before[:3, 3], after[:3, 3]
    # Allow sub-picometre noise and a few binary64 roundoff units at the origins
    # being compared. Neither the parent translation nor a different axis can
    # justify losing a metre from a component that is near zero.
    origin_tol = 1e-12 + (8 * eps) * np.minimum(abs(old_origin), abs(new_origin))
    if not np.all(abs(old_origin - new_origin) <= origin_tol):
        return False
    old_linear, new_linear = before[:3, :3], after[:3, :3]
    # Near-zero coefficients from rotation/shear can have rounding noise, but
    # the scale of a large axis must not hide an error across a small axis.
    linear_size = np.minimum(abs(old_linear).max(axis=0), abs(old_linear).max(axis=1)[:, None])
    return bool(np.all(abs(old_linear - new_linear) <= (32 * eps) * linear_size))


def _compose(parent: np.ndarray | None, local: np.ndarray) -> np.ndarray:
    return local if parent is None else parent @ local


class _Reparenting:
    """Evaluate unchanged and proposed trees with the same root-first products."""

    def __init__(self, nodes: Sequence[SceneGroupNode], by_id: dict[str, SceneGroupNode]):
        self.by_id = by_id
        self.children: defaultdict[str | None, list[SceneGroupNode]] = defaultdict(list)
        for node in nodes:
            self.children[node.parent_id].append(node)
        self.locals: dict[str, np.ndarray] = {}
        self.worlds: dict[str, np.ndarray] = {}

    def local(self, node: SceneGroupNode) -> np.ndarray:
        if node.id not in self.locals:
            self.locals[node.id] = node.matrix()
        return self.locals[node.id]

    def world(self, node_id: str | None) -> np.ndarray | None:
        pending = []
        while node_id is not None and node_id not in self.worlds:
            node = self.by_id[node_id]
            pending.append(node)
            node_id = node.parent_id
        world = self.worlds.get(node_id) if node_id is not None else None
        for node in reversed(pending):
            world = _compose(world, self.local(node))
            self.worlds[node.id] = world
        return world

    def _preserves_subtree(
        self, node: SceneGroupNode, before: np.ndarray, after: np.ndarray
    ) -> bool:
        pending = [(node, before, after)]
        while pending:
            current, old_world, new_world = pending.pop()
            if not np.isfinite(old_world).all() or not np.isfinite(new_world).all():
                return False
            if not np.array_equal(old_world, new_world) and not _same_world(old_world, new_world):
                return False
            for child in self.children[current.id]:
                local = self.local(child)
                pending.append((child, old_world @ local, new_world @ local))
        return True

    def try_move(
        self,
        node: SceneGroupNode,
        matrix: np.ndarray,
        parent_world: np.ndarray | None,
        *,
        keep_trs: bool,
        visible: bool,
    ) -> PlacementMove | None:
        before = self.world(node.id)
        assert before is not None

        def preserving_move(local: np.ndarray, *, keep_trs: bool) -> PlacementMove | None:
            try:
                candidate = _move(node, local, keep_trs=keep_trs, visible=visible)
            except ValueError:
                return None
            # Compare what the caller will actually save, including retained TRS.
            saved = (
                trs_matrix(candidate.position, node.quaternion, node.scale)
                if candidate.local_matrix is None
                else np.asarray(candidate.local_matrix).reshape((4, 4), order="F")
            )
            after = _compose(parent_world, saved)
            return candidate if self._preserves_subtree(node, before, after) else None

        with np.errstate(over="ignore", invalid="ignore"):
            if candidate := preserving_move(matrix, keep_trs=keep_trs):
                return candidate
            # Refit against the already-evaluated saved world pose, not against
            # a regrouped local product that may already have lost information.
            fitted = before.copy()
            if parent_world is not None:
                fitted[:3, 3] -= parent_world[:3, 3]
                try:
                    fitted[:3, :] = np.linalg.solve(parent_world[:3, :3], fitted[:3, :])
                except np.linalg.LinAlgError:
                    return None
            if keep_trs and (candidate := preserving_move(fitted, keep_trs=True)):
                return candidate
            return preserving_move(fitted, keep_trs=False)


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
    reparenting = _Reparenting(nodes, by_id)
    frames = []
    try:
        with np.errstate(over="raise", invalid="raise"):
            destination = reparenting.world(parent)
            for node in top:
                path = paths[node.id]
                cut = path[: path.index(parent)] if parent is not None else path
                if parent is None:
                    # The destination is the world frame; reuse the saved evaluation.
                    frame = reparenting.world(node.id)
                    assert frame is not None
                else:
                    # The relative product is only a candidate: an intermediate
                    # can overflow here without overflowing in the saved chain.
                    with np.errstate(over="ignore", invalid="ignore"):
                        frame = None
                        for ancestor in reversed(cut):
                            frame = _compose(frame, reparenting.local(by_id[ancestor]))
                        frame = _compose(frame, reparenting.local(node))
                frames.append((node, frame, cut))
        first_origin = frames[0][1][:3, 3]
        # A nonzero pivot can change rounding even below unselected descendants.
        # If it fails, retry using the containing frame's origin before refusing.
        zero_origin = np.zeros(3)
        pivots = (
            (first_origin, zero_origin)
            if np.isfinite(first_origin).all() and first_origin.any()
            else (zero_origin,)
        )
        for pivot in pivots:
            group_local = trs_matrix(pivot, (0, 0, 0, 1), (1, 1, 1))
            with np.errstate(over="ignore", invalid="ignore"):
                group_world = _compose(destination, group_local)
            if not np.isfinite(group_world).all():
                continue
            members = []
            for node, frame, cut in frames:
                shifted = frame.copy()
                with np.errstate(over="ignore", invalid="ignore"):
                    shifted[:3, 3] -= pivot
                move = reparenting.try_move(
                    node,
                    shifted,
                    group_world,
                    keep_trs=not cut,
                    visible=node.visible and all(by_id[item].visible for item in cut),
                )
                if move is None:
                    break
                members.append(move)
            else:
                return GroupPlan(parent, tuple(pivot.tolist()), tuple(members))
    except FloatingPointError as error:
        raise ValueError("Cannot preserve a nonfinite world transform") from error
    raise ValueError(_POSE_ERROR)


def plan_ungroup(nodes: Sequence[SceneGroupNode], group_id: str) -> UngroupPlan:
    """Promote direct children only, keeping each child subtree and effective visibility."""
    by_id = {node.id: node for node in nodes}
    group = by_id.get(group_id)
    if group is None:
        raise KeyError("Scene group not found in this project")
    if not group.group:
        raise ValueError("Only a scene group can be ungrouped")
    _ancestor_ids(by_id, group)
    reparenting = _Reparenting(nodes, by_id)
    group_local = reparenting.local(group)
    only_translation = np.array_equal(group_local[:3, :3], np.eye(3))
    members = []
    try:
        with np.errstate(over="raise", invalid="raise"):
            destination = reparenting.world(group.parent_id)
            for node in reparenting.children[group_id]:
                if not node.spatial:
                    raise ValueError("Scene groups cannot contain non-spatial objects")
                with np.errstate(over="ignore", invalid="ignore"):
                    local = group_local @ reparenting.local(node)
                move = reparenting.try_move(
                    node,
                    local,
                    destination,
                    keep_trs=only_translation,
                    visible=group.visible and node.visible,
                )
                if move is None:
                    raise ValueError(_POSE_ERROR)
                members.append(move)
    except FloatingPointError as error:
        raise ValueError("Cannot preserve a nonfinite world transform") from error
    return UngroupPlan(group.parent_id, tuple(members))
