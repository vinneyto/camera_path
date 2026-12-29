import type { Matrix4, Object3D } from "three";

/** Only native scene model roots register here. GLB extras cannot claim a placement. */
export const viewportTimelinePlacements = new WeakMap<Object3D, string>();

/** Includes the assembled basis of #469, not just the exploded draw matrix. */
export const viewportTimelineContactBases = new WeakMap<Object3D, Matrix4>();
