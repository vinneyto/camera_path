import type { Anchor, Vec3 } from "@camera-path/types/project";
import { ANCHOR_TRANSFORM_PRECISION } from "../constants";
import { getAnchorLabel } from "../lib/get-anchor-label";
import { ANCHOR_PLACEMENT_HEIGHT } from "./anchor-placement-constants";

export function createSurfaceAnchor(
  anchors: Anchor[],
  position: Vec3,
  normal: Vec3,
) {
  return {
    label: getAnchorLabel(anchors),
    surface_position: position.map((v) =>
      Number(v.toFixed(ANCHOR_TRANSFORM_PRECISION)),
    ) as Vec3,
    surface_normal: normal.map((v) =>
      Number(v.toFixed(ANCHOR_TRANSFORM_PRECISION)),
    ) as Vec3,
    lift: ANCHOR_PLACEMENT_HEIGHT,
    lift_axis: "world_up" as const,
  };
}
