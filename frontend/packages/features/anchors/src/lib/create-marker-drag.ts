import { Matrix4, Vector4, type Camera } from "three";
import type { Vec3 } from "@camera-path/types/project";

export type MarkerDragSource = { base: Vec3 } & (
  | { kind: "comment" }
  | { kind: "anchor"; height: number; legacyPosition?: Vec3 }
);

export interface MarkerDragSample {
  position: Vec3;
  icon: "anchor" | "comment";
  lift: number;
  commit: boolean;
}

type Point = { x: number; y: number };
type Bounds = Pick<DOMRect, "left" | "top" | "width" | "height">;
const DRAG_SLOP = 8;
const RAISE_THRESHOLD = 12;
const COLLAPSE_SNAP = 10;

export function createMarkerDrag(
  camera: Camera,
  bounds: Bounds,
  source: MarkerDragSource,
  start: Point,
) {
  // In clip space the world-Y line is base + height * axis. Its projected
  // direction is constant, but perspective makes height per pixel nonlinear.
  const projection = new Matrix4().multiplyMatrices(
    camera.projectionMatrix,
    camera.matrixWorldInverse,
  );
  const base = new Vector4(...source.base, 1).applyMatrix4(projection);
  const axis = new Vector4(0, 1, 0, 0).applyMatrix4(projection);
  const dx = ((axis.x * base.w - base.x * axis.w) * bounds.width) / 2;
  const dy = ((base.y * axis.w - axis.y * base.w) * bounds.height) / 2;
  const span = Math.hypot(dx, dy);
  const height = source.kind === "anchor" ? source.height : 0;
  if (
    base.w <= 0 ||
    base.w + height * axis.w <= 0 ||
    span / (base.w * base.w) < 0.0001
  )
    return null;
  const initialOffset = (height * span) / (base.w * (base.w + height * axis.w));
  // An anchor already at the base still needs a deliberate downward drag.
  const collapseOffset = Math.max(DRAG_SLOP, initialOffset);
  const legacy =
    source.kind === "anchor" && source.legacyPosition
      ? new Vector4(...source.legacyPosition, 1).applyMatrix4(projection)
      : null;
  // For a normal-lifted glyph, also accept a drop on its actual base.
  // Compare displacement from the grab so the icon's hit-area offset cancels out.
  const legacyToBase =
    legacy && legacy.w > 0
      ? {
          x: ((base.x / base.w - legacy.x / legacy.w) * bounds.width) / 2,
          y: ((legacy.y / legacy.w - base.y / base.w) * bounds.height) / 2,
        }
      : null;
  let moved = false;

  return {
    sample(point: Point): MarkerDragSample | null {
      const x = point.x - start.x;
      const y = point.y - start.y;
      moved ||= Math.hypot(x, y) >= DRAG_SLOP;
      if (!moved) return null;
      const along = (x * dx + y * dy) / span;
      const across = (x * dy - y * dx) / span;
      const offset = Math.max(0, initialOffset + along);
      const collapsing = source.kind === "anchor";
      const snap =
        collapsing &&
        ((along < 0 &&
          Math.hypot(along + collapseOffset, across) <= COLLAPSE_SNAP) ||
          (legacyToBase !== null &&
            Math.hypot(legacyToBase.x, legacyToBase.y) >= DRAG_SLOP &&
            Math.hypot(x - legacyToBase.x, y - legacyToBase.y) <=
              COLLAPSE_SNAP));
      const denominator = span - offset * base.w * axis.w;
      if (!snap && denominator <= 0) return null;
      const lift = snap ? 0 : (offset * base.w * base.w) / denominator;
      if (!Number.isFinite(lift) || !Number.isFinite(source.base[1] + lift))
        return null;
      const inside =
        point.x >= bounds.left &&
        point.y >= bounds.top &&
        point.x < bounds.left + bounds.width &&
        point.y < bounds.top + bounds.height;
      return {
        position: [source.base[0], source.base[1] + lift, source.base[2]],
        icon: snap || (!collapsing && lift === 0) ? "comment" : "anchor",
        lift,
        commit: inside && (collapsing ? snap : along >= RAISE_THRESHOLD),
      };
    },
    get moved() {
      return moved;
    },
  };
}
