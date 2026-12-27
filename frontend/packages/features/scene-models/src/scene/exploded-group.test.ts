import { Matrix4, Vector3 } from "three";
import { describe, expect, it } from "vitest";
import type { SceneObject } from "@camera-path/types/api";
import { createSceneGroupScope } from "@camera-path/types/create-scene-group-scope";
import { resolveSceneObjectTransforms } from "./resolve-scene-object-transforms";
import { resolveExplodedGroup } from "./resolve-exploded-group";
import { explodedGroupOffsets } from "./exploded-group-offsets";
import { offsetWorldMatrix } from "@camera-path/scene-runtime/interaction/offset-world-matrix";

function member(
  id: string,
  parent_id: string | null,
  x: number,
  group = false,
  visible = true,
): SceneObject {
  return {
    id,
    name: id,
    project_id: "fixture",
    sort_order: 0,
    parent_id,
    group,
    visible,
    position: [x, 0, 0],
    quaternion: [0, 0, 0, 1],
    scale: [1, 1, 1],
    format: null,
    download_url: null,
    library_asset_id: null,
    library_asset_file_id: null,
    primitive: group ? null : '{"type":"cube"}',
  };
}

const objects = [
  {
    ...member("outer", null, 10, true),
    local_matrix: [2, 0.3, 0, 0, 0.4, 3, 0.1, 0, 0, 0, -0.5, 0, 10, 4, 0, 1],
  },
  member("inner", "outer", 2, true),
  member("a", "inner", 0),
  member("b", "inner", 1),
  member("left", "outer", -2),
  member("hidden-branch", "outer", 10, true, false),
  member("hidden", "hidden-branch", 0),
  member("outside", null, -80),
];
const bounds = {
  a: { min: [13, 4, -1], max: [15, 5, 1], center: [14, 4.5, 0], radius: 2 },
  b: { min: [16, 5, -1], max: [18, 8, 1], center: [17, 6.5, 0], radius: 2 },
  left: { min: [5, 2, -1], max: [8, 4, 1], center: [6.5, 3, 0], radius: 2 },
  hidden: { center: [28, 4, 0], radius: 10 },
  outside: { center: [-80, 0, 0], radius: 10 },
} satisfies Parameters<typeof resolveExplodedGroup>[2];
const assembled = resolveSceneObjectTransforms(objects);

function layout(path: string[]) {
  return resolveExplodedGroup(
    objects,
    createSceneGroupScope(objects, path),
    bounds,
  )!;
}

function position(matrix: Matrix4) {
  return new Vector3().setFromMatrixPosition(matrix);
}

describe("exploded group presentation", () => {
  it("uses assembled visible geometry bounds in world space, not group pivots or outside bounds", () => {
    expect(layout(["outer"]).center?.toArray()).toEqual([11.5, 5, 0]);
    expect(layout(["outer", "inner"]).center?.toArray()).toEqual([15.5, 6, 0]);
    expect(layout([])).toBeNull();
  });

  it("translates each direct member radially, including its whole subtree without altering any linear coefficients", () => {
    const group = layout(["outer"]);
    const offsets = explodedGroupOffsets(group, group.center!, 2);
    const matrix = assembled.get("a")!.matrix;
    const shown = offsetWorldMatrix(matrix, offsets.get("a"));
    expect(shown.elements.slice(0, 12)).toEqual(matrix.elements.slice(0, 12));
    expect(shown.elements[15]).toBe(matrix.elements[15]);
    expect(offsets.get("a")).toEqual(offsets.get("inner"));
    expect(offsets.get("b")).toEqual(offsets.get("inner"));
    expect(offsets.has("outer")).toBe(false);
    expect(offsets.has("outside")).toBe(false);
    expect(position(shown)).toEqual(position(matrix).add(offsets.get("a")!));
    // The subtree midpoint is set by the union of a and b's geometry, not
    // by the group's sheared origin or an average of the two asset pivots.
    const radial = new Vector3(15.5, 6, 0).sub(group.center!);
    expect(offsets.get("inner")!.toArray()).toEqual(
      radial.multiplyScalar(2).toArray(),
    );
    expect(position(matrix).x).toBe(14);
  });

  it("inspects the nested group independently and returns the original matrix at zero", () => {
    const group = layout(["outer", "inner"]);
    const offsets = explodedGroupOffsets(group, group.center!, 1);
    expect(offsets.get("a")).not.toEqual(offsets.get("b"));
    expect(offsets.has("left")).toBe(false);
    expect(offsets.has("inner")).toBe(false);
    const assembledOffsets = explodedGroupOffsets(group, group.center!, 0);
    const matrix = assembled.get("a")!.matrix;
    expect(offsetWorldMatrix(matrix, assembledOffsets.get("a"))).toBe(matrix);
  });

  it("uses sphere bounds when available and never invents a radial origin for a pending direct part", () => {
    const scope = createSceneGroupScope(objects, ["outer"]);
    expect(resolveExplodedGroup(objects, scope, {})?.center).toBeNull();
    const group = resolveExplodedGroup(objects, scope, {
      a: { center: [14, 4.5, 0], radius: 2 },
    })!;
    expect(group.center?.toArray()).toEqual([14, 4.5, 0]);
    expect(group.directCenters.has("left")).toBe(false);
    const offsets = explodedGroupOffsets(group, new Vector3(12, 4.5, 0), 2);
    expect(offsets.has("left")).toBe(false);
    expect(offsets.get("b")?.toArray()).toEqual([4, 0, 0]);
  });
});
